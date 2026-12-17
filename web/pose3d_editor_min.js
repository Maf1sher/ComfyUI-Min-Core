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
      throw new Error("Brak eksportu Pose3DEditor w module edytora Min-Core.");
    }
    Pose3DEditorUI = EditorClass;
    return Pose3DEditorUI;
  })
  .catch((error) => {
    editorLoadError = error;
    console.error("[Min-Core] Nie można załadować wbudowanego edytora 3D.", error);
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
  if (!link) throw new Error(`Nie można odczytać połączenia ${name}.`);
  let source = getNode(link.origin_id);
  let slot = Number(link.origin_slot ?? 0);

  // Follow reroutes to the real Python node.  graphToPrompt will resolve them
  // too, but the sink needs the final source id.
  const seen = new Set();
  while (source?.isVirtualNode) {
    if (seen.has(source)) throw new Error(`Cykl w połączeniu ${name}.`);
    seen.add(source);
    const nextLinkId = source.inputs?.[0]?.link;
    if (nextLinkId == null) throw new Error(`Reroute ${name} nie ma wejścia.`);
    const nextLink = getLink(nextLinkId);
    if (!nextLink) throw new Error(`Nie można odczytać reroute ${name}.`);
    source = getNode(nextLink.origin_id);
    slot = Number(nextLink.origin_slot ?? 0);
    if (!source) throw new Error(`Nie znaleziono źródła reroute ${name}.`);
  }

  if (!source) throw new Error(`Nie znaleziono źródła ${name}.`);
  if (source.mode !== undefined && source.mode !== 0) {
    throw new Error(`Źródło ${name} jest wyciszone lub bypassowane.`);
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
    return "Nieznany błąd kolejki.";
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
  if (!output || typeof output !== "object") throw new Error("ComfyUI nie zwrócił promptu.");

  const sinkId = `mincore_import_${requestId}`;
  const sinkInputs = { request_id: requestId };

  for (const [label, link] of [["a", links.a], ["b", links.b]]) {
    if (!link) continue;
    const source = output[link.id];
    if (!source) throw new Error(`Brak node'a SAM ${label.toUpperCase()} w prompcie.`);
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
    if (!entry) throw new Error(`Brak node'a ${key} w prompcie importu.`);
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
  if (keep.size === 0) throw new Error("Brak gałęzi SAM do importu.");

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
  if (!queued?.prompt_id) throw new Error("ComfyUI nie zwrócił prompt_id.");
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
      if (payload.request_id !== requestId) throw new Error("Otrzymano wynik innego importu.");
      return payload;
    }
    const messages = history?.status?.messages ?? [];
    const failure = messages.find(([type]) => type === "execution_error" || type === "execution_interrupted");
    if (failure) throw new Error(failure[1]?.exception_message ?? "Import póz został przerwany.");
    if (history?.status?.completed) throw new Error("Import zakończył się bez wyniku.");
    if (Date.now() > deadline) throw new Error("Import póz przekroczył limit czasu.");
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error("Import póz został anulowany.");
}

function validatePayload(payload, requestId) {
  if (!payload || payload.version !== 1 || payload.request_id !== requestId) {
    throw new Error("Nieprawidłowy wynik importu póz.");
  }
  if (!Array.isArray(payload.people) || payload.people.length === 0) {
    throw new Error("Import nie zwrócił żadnych póz.");
  }
  if (payload.people.length > MAX_PEOPLE) {
    throw new Error(`Za dużo póz: ${payload.people.length} (limit ${MAX_PEOPLE}).`);
  }
  for (const [index, person] of payload.people.entries()) {
    if (!person || person.version !== 1 || person.source !== "MHR") {
      throw new Error(`Pose ${index + 1} ma nieobsługiwany format.`);
    }
    if (!validShape(person.shape)) throw new Error(`Pose ${index + 1} ma nieprawidłowy shape.`);
    if (!Array.isArray(person.parents) || person.parents.length !== 127) {
      throw new Error(`Pose ${index + 1} ma nieprawidłową hierarchię.`);
    }
    if (!Array.isArray(person.joints) || person.joints.length !== 127) {
      throw new Error(`Pose ${index + 1} ma nieprawidłową liczbę stawów.`);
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
        throw new Error(`Pose ${index + 1}, joint ${jointIndex} ma nieprawidłowe transformacje.`);
      }
    }
    if (person.cam_t !== undefined && !finiteVector(person.cam_t, 3)) {
      throw new Error(`Pose ${index + 1} ma nieprawidłowy cam_t.`);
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
    ui.setStatus(`Capture gotowy (${Math.max(1, Math.round(length / 1024))} KB). Zakolejkuj workflow.`);
  } catch (error) {
    ui.setStatus(`Capture nie powiódł się: ${error.message}`);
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
      throw new Error("Podłącz co najmniej jedno wyjście SAM 3D Body Process Multiple do Pose A lub Pose B.");
    }
    if (links.a && links.b && links.a.id === links.b.id && links.a.slot === links.b.slot) {
      throw new Error("Pose A i Pose B wskazują to samo wyjście. Podłącz dwa różne wyniki SAM.");
    }
    if (ui.bodies.length > 0) {
      const confirmed = window.confirm(
        "Zastąpić obecne pozy w edytorze pozami z wejść SAM? Możesz cofnąć zmianę przyciskiem Undo."
      );
      if (!confirmed) return;
    }
    await ui.ready;
  } catch (error) {
    if (!ui.disposed) ui.setStatus(`Nie można wczytać póz: ${error.message}`);
    return;
  }
  if (ui.disposed) return;

  const requestId = crypto.randomUUID();
  ui.importing = true;
  ui.samImportJob = requestId;
  ui.notifyUiChanged();
  try {
    ui.setStatus("Wczytywanie póz: przygotowanie promptu…");
    // NKDMaskPainter saves its hidden layer with a 300 ms debounce.
    await new Promise((resolve) => setTimeout(resolve, MASK_DEBOUNCE_MS));
    const { output, sinkId } = await buildImportPrompt(node, links, requestId);
    ui.setStatus("Wczytywanie póz: kolejkowanie SAM…");
    const promptId = await queueImportPrompt(output);
    ui.setStatus("Wczytywanie póz: oczekiwanie na SAM…");
    const payload = await waitForImport(ui, promptId, sinkId, requestId);
    const people = validatePayload(payload, requestId);
    ui.setStatus("Wczytywanie póz: aplikowanie…");
    await ui.importPoses(people, {
      bodyA: widgetValue(node, "body_a", "female"),
      bodyB: widgetValue(node, "body_b", "female"),
      layout: widgetValue(node, "layout", "side_by_side"),
      spacing: Number(widgetValue(node, "spacing", 1.2)),
    });
  } catch (error) {
    console.error("[Min-Core] Import póz nie powiódł się.", error);
    if (!ui.disposed) ui.setStatus(`Wczytywanie póz nie powiodło się: ${error.message}`);
  } finally {
    if (ui.samImportJob === requestId) ui.samImportJob = null;
    ui.importing = false;
    if (!ui.disposed) ui.notifyUiChanged();
  }
}

function installEditorActions(ui, node) {
  ui.addToolbarAction({
    id: "load",
    label: "Wczytaj pozy z wejść",
    title: "Uruchamia tylko gałęzie SAM podłączone do pose A/B i wczytuje wynik do edytora.",
    fontWeight: "600",
    isEnabled: () => canImport(ui, node),
    onClick: () => loadFromInputs(ui, node),
  });
  ui.addToolbarAction({
    id: "capture",
    label: "Odśwież capture",
    title: "Ręcznie odświeża obraz i mapy głębi. Kolejka robi to automatycznie.",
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
      if (!ui) throw new Error("Edytor 3D jeszcze się ładuje. Spróbuj ponownie po chwili.");
      await ui.ready;
      ui.commit();
      return poseWidget.value;
    };
  }

  const renderWidget = widget(node, "render_data");
  if (renderWidget) {
    renderWidget.serializeValue = async () => {
      const ui = getUI();
      if (!ui) throw new Error("Edytor 3D jeszcze się ładuje. Spróbuj ponownie po chwili.");
      await ui.ready;
      ui.capture();
      if (!renderWidget.value) {
        throw new Error(
          "Nie udało się wykonać capture 3D Pose Editor. Odśwież stronę lub kliknij „Odśwież capture” w oknie edytora i zakolejkuj ponownie."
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
      root.textContent = "Ładowanie edytora 3D…";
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
          if (!Pose3DEditorUI) throw editorLoadError ?? new Error("Brak klasy edytora 3D.");
          ui = new Pose3DEditorUI(node, root);
          node._pose3d = ui;
          installEditorActions(ui, node);
          const initialReady = ui.ready;
          initialReady?.catch?.(() => {});
          initialReady?.then?.(() => {
            if (ui.disposed || ui.loading) return;
            if (!ui.bodies.length) {
              ui.setStatus("Edytor gotowy. Podłącz SAM do Pose A/B i kliknij „Wczytaj pozy z wejść”.");
            } else {
              ui.setStatus("Edytor gotowy. Capture odświeży się automatycznie przy kolejce.");
            }
            console.info(`[Min-Core] 3D Pose Editor Min v${EDITOR_MIN_VERSION} ready.`, { node: node.id });
          });
          ui.notifyUiChanged();
          node.setSize([520, Math.max(660, node.computeSize?.()[1] || 0)]);
        } catch (error) {
          console.error("[Min-Core] Nie można utworzyć edytora 3D.", error);
          root.replaceChildren();
          root.style.cssText = "padding:12px;color:#f2a0a0;font:12px sans-serif;line-height:1.5";
          root.textContent =
            "Nie można załadować edytora 3D. Sprawdź, czy pliki paczki Min-Core w web/pose3d " +
            "są kompletne i odśwież stronę (Ctrl+F5). " +
            (error?.message ? `Szczegóły: ${error.message}` : "");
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
        console.error("[Min-Core] Błąd podczas usuwania edytora 3D.", error);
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
          content: "Otwórz edytor 3D",
          callback: () => this._pose3d?.openWindow?.(),
        });
      }
      return result;
    };
  },
});
