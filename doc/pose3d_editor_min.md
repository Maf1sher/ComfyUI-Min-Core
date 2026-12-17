# 3D Pose Editor Min

A browser 3D editor for combining and editing two SAM 3D Body poses. The node
shows a live preview of the rendered scene and lets you rotate the output
camera directly in the graph. All pose, shape, lighting and output settings are
edited in a dedicated window opened from the node.

Connect two `SAM3D_MULTI_OUTPUT` values, open the editor window, click
**Load poses from inputs**, edit both bodies, and queue the workflow to render
the combined image, OpenPose, depth, normal and color-ID passes.

The node is based on the 3D Pose Editor from
[comfyui_toyxyz_test_nodes](https://github.com/toyxyz/ComfyUI_toyxyz_test_nodes).
Its browser editor module and MHR body assets are bundled in this pack under
`web/pose3d/`. The original `comfyui_toyxyz_test_nodes` pack is not required at
runtime, and no other custom node pack is required for the editor. See
[Requirements](#requirements).

## Requirements

- [ComfyUI-SAM3DBody](https://github.com/PozzettiAndrea/ComfyUI-SAM3DBody) for
  `SAM3DBodyProcessMultiple` and `SAM3D_MULTI_OUTPUT`.
- A browser with WebGL. The node renders and captures the scene preview in the
  ComfyUI browser tab; it cannot produce `render_data` in a headless API queue.
- Opening the editor window creates a second WebGL context for that window. It
  is released when the window closes.

## Usage

1. Add **3D Pose Editor Min**.
2. Connect the `multi_mesh_data` output of one **SAM 3D Body Process Multiple**
   node to **Pose A**, and the second one to **Pose B**.
3. Set **Body A** / **Body B** to `female` or `male` as appropriate.
4. Choose **Layout**:
   - `side_by_side` (default) places the characters next to each other.
   - `camera` uses the SAM `pred_cam_t` positions. This is experimental and
     assumes both SAM outputs share the same source image/camera.
5. Click **Open 3D Editor** in the node (or use the node context menu entry
   **Open 3D Editor**) to open the dedicated editor window.
6. In the window toolbar click **Load poses from inputs**. The node queues a small
   temporary prompt that contains only the two SAM branches and an internal
   converter. Existing results are reused when ComfyUI has them cached.
7. Edit the bodies in the window: select a joint/limb/IK target, use **W / E /
   R** or the transform tools, adjust shape sliders, move the root, change body
   color/root size, lighting, floor and outline visibility.
8. Optional: use **Refresh capture** in the window toolbar to force a browser
   render capture and verify that the editor can produce images. The status
   line shows the capture size when it succeeds.
9. Queue the workflow. The editor renders the current scene into the `images`,
   `openpose`, `depth`, `normal` and `color_id` outputs.

### Node preview vs. editor window

- The node widget is a **live preview** of the scene. It has no editing controls
  other than camera movement:
  - left-drag: orbit camera,
  - right-drag: pan camera,
  - wheel: zoom.
- The **editor window** is a large modal dialog with a small margin around it;
  the dimmed ComfyUI workflow remains visible in that margin but cannot be
  interacted with. It cannot be moved or resized. Click the dimmed margin,
  press `Esc`, or use the `×` button to close it. Closing the window keeps the
  scene, selection and undo/redo history; reopening it restores the same state.
  Only one editor window is open per node.
- The editor viewport fills the editor workspace and adapts to the window area
  rather than the node output proportions. The **width** / **height** widgets
  control only the framing of the node preview and the rendered outputs.
- The node preview and the editor window share the same scene and output camera.
  Camera changes in either view update the other view immediately; the preview
  in the node is the final camera framing used by all rendered outputs. The
  editor shows the same camera view with the extra area visible at its aspect
  ratio instead of letterboxing the output frame.
- **FOV**, **Save camera view** and **Load camera view** are in the editor window
  toolbar. **Reset view** resets the camera to the default framing.
- Keyboard shortcuts `W` (move), `E` (rotate) and `R` (scale) work in the editor
  window while the 3D viewport has focus. Typing in number fields does not
  trigger them.
- Importing poses, adding bodies and `Reset pose` refresh the model tree and
  shape panels in the open window and the live preview in the node.

The imported scene is saved in the workflow through the hidden `pose_data`
widget. The browser capture (`render_data`) is transient: it is cleared after
execution and after edits. Capturing during queue works from the node preview
renderer even when the editor window is closed, as long as the node preview has
finished loading.

## Inputs

- **width** / **height** - output resolution (64-4096) and aspect ratio of the
  node preview and rendered outputs. They do not change the editor viewport
  layout.
- **multi_pose_a** / **multi_pose_b** (optional, lazy) - SAM 3D Body
  `SAM3D_MULTI_OUTPUT` values. They are only used by the **Load poses from
  inputs** action in the editor window, not by normal editor execution.
- **body_a** / **body_b** - MHR body preset for the imported characters.
- **layout** - `side_by_side` or `camera`.
- **spacing** - distance in metres for `side_by_side`.
- **pose_data** - hidden scene state.
- **render_data** - hidden browser capture.

## Outputs

- **images** - the rendered scene.
- **openpose** - COCO-18 OpenPose image for both bodies.
- **depth** - normalized depth pass.
- **normal** - normal pass.
- **color_id** - flat body-color pass.

The region-painter transport output of the original Toyxyz editor is not
exposed by this node.

## Conversion notes

The SAM estimator does not expose the 204-value `mhr_model_params` vector used
by the original Toyxyz importer. The internal converter reconstructs it from
`global_rot`, `body_pose_params`, `hand_pose_params`, `scale_params` and the
small head buffers in the SAM checkpoint, then applies the MHR parameter
transform. The result is validated against the SAM joint positions before
import; an incompatible SAM/MHR version produces a clear error instead of a
silently wrong pose.

Limitations:

- The editor uses MHR LOD1 identity shape. SAM pose correctives and facial
  expressions are not represented, so the rendered mesh can differ from the SAM
  mesh in extreme poses or expressions. Joints and OpenPose remain correct.
- `adjust_position_from_depth` / `depth_scale_factor` outputs are rejected:
  depth scaling changes the saved mesh/joints but not the raw pose parameters.
  Disable it for these inputs.
- The importer is limited to 8 people per import.
- Only top-level workflows are supported for the temporary SAM prompt; group
  nodes and subgraphs are not traced.
- A normal editor queue still validates the linked SAM subgraph even though it
  does not execute it.

## Troubleshooting

- **"Cannot load the 3D editor"** - make sure the Min-Core pack files
  under `web/pose3d/` are complete, restart ComfyUI and hard-refresh the page
  (Ctrl+F5). The node imports `pose3d/pose3d_editor.js` and `pose3d/pose3d.css`
  from its own extension directory.
- **No 3D preview / no "Open 3D Editor" button in the node** - the Min-Core
  frontend extension was not loaded (stale page) or the bundled editor import
  failed. Hard-refresh the page and check the browser console for
  `[Min-Core]`/`mincore.pose3d` errors.
- **Editor window does not open or is blank** - check the browser console for
  WebGL errors. Close other editor windows or unused tabs to free WebGL
  contexts, hard-refresh with Ctrl+F5, and try again.
- **"Loading poses failed"** - check the editor status line and the
  ComfyUI server log. The error usually comes from a missing SAM model, a
  mismatched SAM/MHR checkpoint, or a SAM branch that is muted/bypassed.
- **"render capture is missing"** - the browser-side capture was not included
  in the prompt. Restart ComfyUI fully after updating the node, then hard-refresh
  the ComfyUI page (Ctrl+F5) so the current Min-Core frontend extension loads.
  Make sure the node preview renders the scene and wait for the status line to
  say the editor is ready; open the editor window and use **Refresh capture** to
  verify (the status line should show a size). Then queue from the same tab. A
  headless/API queue cannot produce `render_data`. Capture no longer requires
  the editor window to stay open during queue.
- **The imported mesh differs from the SAM preview** - expected in bent poses
  because the editor asset does not implement MHR pose correctives.

## Credits

- 3D Pose Editor, MHR body assets and browser renderer:
  [comfyui_toyxyz_test_nodes](https://github.com/toyxyz/ComfyUI_toyxyz_test_nodes).
- SAM 3D Body and MHR data:
  [ComfyUI-SAM3DBody](https://github.com/PozzettiAndrea/ComfyUI-SAM3DBody).
