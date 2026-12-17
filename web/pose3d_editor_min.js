import { app } from "/scripts/app.js";
import { api } from "/scripts/api.js";

const EXTENSION_NAME = "mincore.pose3d";
const NODE_TYPE = "MinCore_Pose3DEditor";
const SINK_TYPE = "MinCore_Pose3DMultiImport";
const EDITOR_URL = new URL("./pose3d/pose3d_editor.js", import.meta.url).href;
const EDITOR_MIN_VERSION = "1.1.0";
const MAX_PEOPLE = 8;
const IMPORT_TIMEOUT_MS = 20 * 60 * 1000;
const MASK_DEBOUNCE_MS = 400;

console.info(`[Min-Core] 3D Pose Editor Min frontend loaded (v${EDITOR_MIN_VERSION}).`);

let Pose3DEditorUI = null;
let editorLoadError = null;
const editorPromise = import(EDITOR_URL)
  .then((module) => {
    const EditorClass = module?.Pose3DEditorUI ?? module?.Pose3DEditor;
    if (typeof EditorClass !== "function") {
      throw new Error("Missing Pose3DEditor export in the Min-Core editor module.");
    }
    Pose3DEditorUI = EditorClass;
    return Pose3DEditorUI;
  })
  .catch((error) => {
    editorLoadError = error;
    console.error("[Min-Core] Cannot load the bundled 3D editor.", error);
    throw error;
  });

function widget(node, name) {
  return node?.widgets?.find((item) => item.name === name);
}

function widgetValue(node, name, fallback) {
  const value = widget(node, name)?.value;
  return value === undefined || value === null || value === "" ? fallback : value;
}

function finiteVector(value, size) {
  return (
    Array.isArray(value) &&
    value.length === size &&
    value.every((item) => typeof item === "number" && Number.isFinite(item))
  );
}

function validShape(shape) {
  return (
    shape?.schema === "MHR.identity45.v1" &&
    Array.isArray(shape.coefficients) &&
    shape.coefficients.length === 45 &&
    shape.coefficients.every((value) => typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 64)
  );
}

function ensureIO(node) {
  const first = node.outputs?.[0];
  if (first?.name === "image") {
    first.name = "images";
    if (first.label === "image") first.label = "images";
  }
  for (const name of ["images", "openpose", "depth", "normal", "color_id"]) {
    if (!node.outputs?.some((output) => output.name === name)) node.addOutput(name, "IMAGE");
  }
  for (const name of ["multi_pose_a", "multi_pose_b"]) {
    if (!node.inputs?.some((input) => input.name === name)) node.addInput(name, "SAM3D_MULTI_OUTPUT");
  }
}

function resolveLink(node, name) {
  const input = node.inputs?.find((item) => item.name === name);
  if (!input || input.link == null) return null;
  const graph = node.graph;
  const getLink = (id) => graph?.getLink?.(id) ?? graph?.links?.[id];
  const getNode = (id) => graph?.getNodeById?.(id) ?? graph?._nodes_by_id?.[id] ?? graph?._nodes?.find((item) => String(item.id) === String(id));

  let link = getLink(input.link);
  if (!link) throw new Error(`Cannot read the ${name} connection.`);
  let source = getNode(link.origin_id);
  let slot = Number(link.origin_slot ?? 0);

  // Follow reroutes to the real Python node.  graphToPrompt will resolve them
  // too, but the sink needs the final source id.
  const seen = new Set();
  while (source?.isVirtualNode) {
    if (seen.has(source)) throw new Error(`Cycle in the ${name} connection.`);
    seen.add(source);
    const nextLinkId = source.inputs?.[0]?.link;
    if (nextLinkId == null) throw new Error(`Reroute ${name} has no input.`);
    const nextLink = getLink(nextLinkId);
    if (!nextLink) throw new Error(`Cannot read reroute ${name}.`);
    source = getNode(nextLink.origin_id);
    slot = Number(nextLink.origin_slot ?? 0);
    if (!source) throw new Error(`Reroute source not found for ${name}.`);
  }

  if (!source) throw new Error(`Source not found for ${name}.`);
  if (source.mode !== undefined && source.mode !== 0) {
    throw new Error(`Source ${name} is muted or bypassed.`);
  }
  return { id: String(source.id), slot, node: source };
}

function suspendPoseSerialization(graph) {
  const restores = [];
  const nodes = graph?._nodes ?? graph?.nodes ?? [];
  for (const candidate of nodes) {
    const editor = candidate?._pose3d;
    if (!editor) continue;
    for (const name of ["pose_data", "render_data"]) {
      const item = editor.widget?.(name);
      if (!item) continue;
      const previous = item.serializeValue;
      item.serializeValue = () => item.value;
      restores.push(() => {
        if (previous === undefined) delete item.serializeValue;
        else item.serializeValue = previous;
      });
    }
  }
  return () => {
    for (let index = restores.length - 1; index >= 0; index -= 1) restores[index]();
  };
}

function formatPromptError(data) {
  const error = data?.error;
  if (typeof error === "string") return error;
  if (error?.message) return error.message;
  const nodeErrors = data?.node_errors;
  if (nodeErrors && typeof nodeErrors === "object") {
    const parts = [];
    for (const entry of Object.values(nodeErrors)) {
      for (const reason of entry?.errors ?? []) parts.push(reason?.message ?? reason?.details ?? String(reason));
    }
    if (parts.length) return parts.join("; ");
  }
  try {
    return JSON.stringify(data).slice(0, 500);
  } catch {
    return "Unknown queue error.";
  }
}

async function buildImportPrompt(node, links, requestId) {
  const graph = node.graph ?? app.rootGraph;
  const restore = suspendPoseSerialization(graph);
  let promptResult;
  try {
    promptResult = await app.graphToPrompt(graph);
  } finally {
    restore();
  }
  const output = promptResult?.output;
  if (!output || typeof output !== "object") throw new Error("ComfyUI did not return a prompt.");

  const sinkId = `mincore_import_${requestId}`;
  const sinkInputs = { request_id: requestId };

  for (const [label, link] of [["a", links.a], ["b", links.b]]) {
    if (!link) continue;
    const source = output[link.id];
    if (!source) throw new Error(`Missing SAM ${label.toUpperCase()} node in the prompt.`);
    sinkInputs[`multi_pose_${label}`] = [link.id, link.slot];
    const modelRef = source.inputs?.model;
    if (Array.isArray(modelRef) && modelRef.length === 2 && output[String(modelRef[0])]) {
      sinkInputs[`sam3d_model_${label}`] = [String(modelRef[0]), Number(modelRef[1])];
    }
  }

  const keep = new Set();
  const visit = (id) => {
    const key = String(id);
    if (keep.has(key)) return;
    const entry = output[key];
    if (!entry) throw new Error(`Missing node ${key} in the import prompt.`);
    keep.add(key);
    const visitInput = (value) => {
      if (!Array.isArray(value)) return;
      if (
        value.length === 2 &&
        (typeof value[0] === "string" || typeof value[0] === "number") &&
        Number.isInteger(value[1]) &&
        output[String(value[0])]
      ) {
        visit(value[0]);
        return;
      }
      for (const item of value) visitInput(item);
    };
    for (const value of Object.values(entry.inputs ?? {})) visitInput(value);
  };

  if (links.a) visit(links.a.id);
  if (links.b) visit(links.b.id);
  if (keep.size === 0) throw new Error("No SAM branch to import.");

  const pruned = {};
  for (const id of keep) pruned[id] = output[id];
  pruned[sinkId] = {
    class_type: SINK_TYPE,
    inputs: sinkInputs,
    _meta: { title: "SAM 3D Pose Import" },
  };
  return { output: pruned, sinkId };
}

async function queueImportPrompt(prompt) {
  const response = await api.fetchApi("/prompt", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      prompt,
      client_id: api.clientId,
      extra_data: { mincore_pose_import: true },
    }),
  });
  const queued = await response.json();
  if (!response.ok) throw new Error(formatPromptError(queued));
  if (!queued?.prompt_id) throw new Error("ComfyUI did not return a prompt_id.");
  return queued.prompt_id;
}

async function waitForImport(ui, promptId, sinkId, requestId) {
  const deadline = Date.now() + IMPORT_TIMEOUT_MS;
  while (!ui.disposed) {
    const response = await api.fetchApi(`/history/${encodeURIComponent(promptId)}`);
    if (!response.ok) throw new Error(`Historia importu: HTTP ${response.status}.`);
    const history = (await response.json())[promptId];
    const payload = history?.outputs?.[sinkId]?.mincore_sam_poses?.[0];
    if (payload) {
      if (payload.request_id !== requestId) throw new Error("Received a result from a different import.");
      return payload;
    }
    const messages = history?.status?.messages ?? [];
    const failure = messages.find(([type]) => type === "execution_error" || type === "execution_interrupted");
    if (failure) throw new Error(failure[1]?.exception_message ?? "Pose import was interrupted.");
    if (history?.status?.completed) throw new Error("Import completed without a result.");
    if (Date.now() > deadline) throw new Error("Pose import timed out.");
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error("Pose import was cancelled.");
}

function validatePayload(payload, requestId) {
  if (!payload || payload.version !== 1 || payload.request_id !== requestId) {
    throw new Error("Invalid pose import result.");
  }
  if (!Array.isArray(payload.people) || payload.people.length === 0) {
    throw new Error("Import returned no poses.");
  }
  if (payload.people.length > MAX_PEOPLE) {
    throw new Error(`Too many poses: ${payload.people.length} (limit ${MAX_PEOPLE}).`);
  }
  for (const [index, person] of payload.people.entries()) {
    if (!person || person.version !== 1 || person.source !== "MHR") {
      throw new Error(`Pose ${index + 1} has an unsupported format.`);
    }
    if (!validShape(person.shape)) throw new Error(`Pose ${index + 1} has an invalid shape.`);
    if (!Array.isArray(person.parents) || person.parents.length !== 127) {
      throw new Error(`Pose ${index + 1} has an invalid hierarchy.`);
    }
    if (!Array.isArray(person.joints) || person.joints.length !== 127) {
      throw new Error(`Pose ${index + 1} has an invalid joint count.`);
    }
    for (const [jointIndex, joint] of person.joints.entries()) {
      if (
        !joint ||
        !finiteVector(joint.position, 3) ||
        !finiteVector(joint.quaternion, 4) ||
        !joint.quaternion.some((value) => value !== 0) ||
        !finiteVector(joint.scale, 3) ||
        !joint.scale.every((value) => value > 1e-6 && value <= 1000)
      ) {
        throw new Error(`Pose ${index + 1}, joint ${jointIndex} has invalid transforms.`);
      }
    }
    if (person.cam_t !== undefined && !finiteVector(person.cam_t, 3)) {
      throw new Error(`Pose ${index + 1} has an invalid cam_t.`);
    }
  }
  return payload.people;
}

function canImport(ui, node) {
  const connected = ["multi_pose_a", "multi_pose_b"].some(
    (name) => node.inputs?.find((input) => input.name === name)?.link != null
  );
  return connected && !ui.disposed && !ui.loading && !ui.importing && !ui.samImportJob;
}

function canCapture(ui) {
  return !ui.disposed && !ui.loading && !ui.importing && !ui.samImportJob;
}

function refreshCapture(ui) {
  if (!canCapture(ui)) return;
  try {
    ui.commit();
    ui.capture();
    const length = ui.widget("render_data")?.value?.length ?? 0;
    ui.setStatus(`Capture ready (${Math.max(1, Math.round(length / 1024))} KB). Queue the workflow.`);
  } catch (error) {
    ui.setStatus(`Capture failed: ${error.message}`);
  }
  ui.notifyUiChanged();
}

async function loadFromInputs(ui, node) {
  if (ui.disposed || ui.importing || ui.loading) return;

  let links;
  try {
    links = {
      a: resolveLink(node, "multi_pose_a"),
      b: resolveLink(node, "multi_pose_b"),
    };
    if (!links.a && !links.b) {
      throw new Error("Connect at least one SAM 3D Body Process Multiple output to Pose A or Pose B.");
    }
    if (links.a && links.b && links.a.id === links.b.id && links.a.slot === links.b.slot) {
      throw new Error("Pose A and Pose B point to the same output. Connect two different SAM results.");
    }
    if (ui.bodies.length > 0) {
      const confirmed = window.confirm(
        "Replace the current poses in the editor with the SAM inputs? You can undo this change with Undo."
      );
      if (!confirmed) return;
    }
    await ui.ready;
  } catch (error) {
    if (!ui.disposed) ui.setStatus(`Cannot load poses: ${error.message}`);
    return;
  }
  if (ui.disposed) return;

  const requestId = crypto.randomUUID();
  ui.importing = true;
  ui.samImportJob = requestId;
  ui.notifyUiChanged();
  try {
    ui.setStatus("Loading poses: preparing prompt…");
    // NKDMaskPainter saves its hidden layer with a 300 ms debounce.
    await new Promise((resolve) => setTimeout(resolve, MASK_DEBOUNCE_MS));
    const { output, sinkId } = await buildImportPrompt(node, links, requestId);
    ui.setStatus("Loading poses: queuing SAM…");
    const promptId = await queueImportPrompt(output);
    ui.setStatus("Loading poses: waiting for SAM…");
    const payload = await waitForImport(ui, promptId, sinkId, requestId);
    const people = validatePayload(payload, requestId);
    ui.setStatus("Loading poses: applying…");
    await ui.importPoses(people, {
      bodyA: widgetValue(node, "body_a", "female"),
      bodyB: widgetValue(node, "body_b", "female"),
      layout: widgetValue(node, "layout", "side_by_side"),
      spacing: Number(widgetValue(node, "spacing", 1.2)),
    });
  } catch (error) {
    console.error("[Min-Core] Pose import failed.", error);
    if (!ui.disposed) ui.setStatus(`Loading poses failed: ${error.message}`);
  } finally {
    if (ui.samImportJob === requestId) ui.samImportJob = null;
    ui.importing = false;
    if (!ui.disposed) ui.notifyUiChanged();
  }
}

function installEditorActions(ui, node) {
  ui.addToolbarAction({
    id: "load",
    label: "Load poses from inputs",
    title: "Runs only the SAM branches connected to Pose A/B and loads the result into the editor.",
    fontWeight: "600",
    isEnabled: () => canImport(ui, node),
    onClick: () => loadFromInputs(ui, node),
  });
  ui.addToolbarAction({
    id: "capture",
    label: "Refresh capture",
    title: "Manually refreshes the render and depth maps. Queuing does this automatically.",
    isEnabled: () => canCapture(ui),
    onClick: () => refreshCapture(ui),
  });
  const executedHandler = (event) => {
    if (String(event?.detail?.node) === String(node.id)) {
      const renderWidget = ui.widget("render_data");
      if (renderWidget) renderWidget.value = "";
    }
  };
  api.addEventListener?.("executed", executedHandler);
  ui.onDispose(() => {
    try {
      api.removeEventListener?.("executed", executedHandler);
    } catch {
      // ignore
    }
  });
  ui.notifyUiChanged();
}

function hookWidgets(node, getUI) {
  if (node._mincoreWidgetsHooked) return;
  node._mincoreWidgetsHooked = true;
  for (const name of ["pose_data", "render_data"]) {
    const item = widget(node, name);
    if (!item) continue;
    item.hidden = true;
    item.options ??= {};
    item.options.hidden = true;
    item.computeSize = () => [0, -4];
  }

  const poseWidget = widget(node, "pose_data");
  if (poseWidget) {
    poseWidget.serializeValue = async () => {
      const ui = getUI();
      if (!ui) throw new Error("The 3D editor is still loading. Try again in a moment.");
      await ui.ready;
      ui.commit();
      return poseWidget.value;
    };
  }

  const renderWidget = widget(node, "render_data");
  if (renderWidget) {
    renderWidget.serializeValue = async () => {
      const ui = getUI();
      if (!ui) throw new Error("The 3D editor is still loading. Try again in a moment.");
      await ui.ready;
      ui.capture();
      if (!renderWidget.value) {
        throw new Error(
          "Failed to capture the 3D Pose Editor. Refresh the page or click \"Refresh capture\" in the editor window and queue again."
        );
      }
      return renderWidget.value;
    };
  }

  for (const name of ["width", "height"]) {
    const item = widget(node, name);
    if (!item) continue;
    const previous = item.callback;
    item.callback = (...args) => {
      previous?.apply(item, args);
      const ui = getUI();
      ui?.onResolutionChanged?.();
      ui?.commit();
    };
  }
}

app.registerExtension({
  name: EXTENSION_NAME,
  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData.name !== NODE_TYPE) return;

    const onNodeCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      onNodeCreated?.apply(this, arguments);
      ensureIO(this);
      this._mincoreRemoved = false;
      this.type ??= NODE_TYPE;
      let ui = null;
      const root = document.createElement("div");
      root.textContent = "Loading 3D editor…";
      root.style.cssText = "padding:12px;color:#bbb;font:12px sans-serif";
      const dom = this.addDOMWidget("pose_editor_min", "div", root, {
        serialize: false,
        hideOnZoom: false,
        getMinHeight: () => 300,
      });
      dom.serialize = false;

      hookWidgets(this, () => ui);
      this._mincoreUpdateLoad = () => ui?.notifyUiChanged?.();

      const node = this;
      const setup = async () => {
        try {
          await editorPromise;
          if (node._mincoreRemoved) return;
          if (!Pose3DEditorUI) throw editorLoadError ?? new Error("Missing 3D editor class.");
          ui = new Pose3DEditorUI(node, root);
          node._pose3d = ui;
          installEditorActions(ui, node);
          const initialReady = ui.ready;
          initialReady?.catch?.(() => {});
          initialReady?.then?.(() => {
            if (ui.disposed || ui.loading) return;
            if (!ui.bodies.length) {
              ui.setStatus("Editor ready. Connect SAM to Pose A/B and click \"Load poses from inputs\".");
            } else {
              ui.setStatus("Editor ready. Capture refreshes automatically when queuing.");
            }
            console.info(`[Min-Core] 3D Pose Editor Min v${EDITOR_MIN_VERSION} ready.`, { node: node.id });
          });
          ui.notifyUiChanged();
          node.setSize([520, Math.max(660, node.computeSize?.()[1] || 0)]);
        } catch (error) {
          console.error("[Min-Core] Cannot create the 3D editor.", error);
          root.replaceChildren();
          root.style.cssText = "padding:12px;color:#f2a0a0;font:12px sans-serif;line-height:1.5";
          root.textContent =
            "Cannot load the 3D editor. Make sure the Min-Core pack files under web/pose3d " +
            "are complete and refresh the page (Ctrl+F5). " +
            (error?.message ? `Details: ${error.message}` : "");
        }
      };
      setup();

      if (!nodeType.prototype._mincoreConnectionsHooked) {
        nodeType.prototype._mincoreConnectionsHooked = true;
        const onConnectionsChange = nodeType.prototype.onConnectionsChange;
        nodeType.prototype.onConnectionsChange = function (...args) {
          const result = onConnectionsChange?.apply(this, args);
          this._mincoreUpdateLoad?.();
          this._pose3d?.notifyUiChanged?.();
          return result;
        };
      }
    };

    const onConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function (info, ...args) {
      const result = onConfigure?.apply(this, info, ...args);
      ensureIO(this);
      hookWidgets(this, () => this._pose3d ?? null);
      this._pose3d?.notifyUiChanged?.();
      if (this._pose3d) this._pose3d.reload?.();
      return result;
    };

    const onRemoved = nodeType.prototype.onRemoved;
    nodeType.prototype.onRemoved = function () {
      this._mincoreRemoved = true;
      try {
        this._pose3d?.dispose?.();
      } catch (error) {
        console.error("[Min-Core] Error while removing the 3D editor.", error);
      }
      this._pose3d = null;
      return onRemoved?.apply(this, arguments);
    };

    const originalGetExtraMenuOptions = nodeType.prototype.getExtraMenuOptions;
    nodeType.prototype.getExtraMenuOptions = function (...args) {
      const result = originalGetExtraMenuOptions?.apply(this, args);
      const options = args[1];
      if (Array.isArray(options)) {
        options.push({
          content: "Open 3D Editor",
          callback: () => this._pose3d?.openWindow?.(),
        });
      }
      return result;
    };
  },
});
