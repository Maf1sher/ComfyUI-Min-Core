# 3D Pose Editor Min

A browser 3D editor for combining and editing two SAM 3D Body poses. The node
shows a live preview rendered from the output camera and lets you set that
camera directly in the graph; the output camera defines the final framing for
all rendered outputs and OpenPose projection. Pose, shape and lighting editing
happens in a dedicated window opened from the node, which has its own transient
navigation view independent of the output camera. A contact mode can pin hands
or feet to the surface of another body and keep those contacts while either
body is edited.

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
- Optional: `comfyui_toyxyz_test_nodes` or another node pack with a compatible
  `TOYXYZ_REGION_PAINTER` input if you want to use the **region painter**
  output.
- Opening the editor window creates a second WebGL context for that window. It
  is released when the window closes.

## Usage

1. Add **3D Pose Editor Min**.
2. Connect the `multi_mesh_data` output of one **SAM 3D Body Process Multiple**
   node to **Pose A**, and the second one to **Pose B**.
3. Choose **Layout**:
   - `side_by_side` (default) places the characters next to each other with a
     fixed 1.2 m spacing.
   - `camera` uses the SAM `pred_cam_t` positions. This is experimental and
     assumes both SAM outputs share the same source image/camera.
4. Click **Open 3D Editor** in the node (or use the node context menu entry
   **Open 3D Editor**) to open the dedicated editor window.
5. In the window toolbar click **Load poses from inputs**. The node queues a small
   temporary prompt that contains only the two SAM branches and an internal
   converter. Existing results are reused when ComfyUI has them cached.
6. Edit the bodies in the window. Only the selected body's joints and IK
   handles are shown. Click its joint or IK handle, or click a body surface to
   select its nearest bone/control; the root circle selects the whole-body
   controller. Click another body's surface or its entry in the model tree to
   switch to it. Hover shows the control name. Click the same spot again
   quickly to cycle controls stacked under the cursor. The toolbar
   **Fingers**, **Toes** and **Jaw** buttons show or hide those optional point
   groups. Use **W / E / R** or the transform buttons for the operations
   available on the selection, drag green IK targets or purple poles directly
   to move them, adjust shape sliders, move the root, change body color/root
   size, lighting, floor and outline visibility. Use **Contact mode** to create
   contacts between limbs and another body's surface.
7. Queue the workflow. The editor renders the current scene into the `images`,
   `openpose`, `depth`, `normal`, `color_id` and `region painter` outputs.

### Contact mode

Contact mode is an editing workflow for interactions such as a hand resting on
another body's shoulder, waist or back:

- Click **Contact mode: On** in the editor toolbar (or press `C` while the
  viewport is focused) to expose the root rings and IK target handles of the
  other bodies, contact markers and the **Contacts** section in the left
  sidebar. The selected body keeps its normal controls. Contact markers,
  preview markers and edit helpers are editor-only and do not appear in the
  node preview or in any rendered output.
- Contacts are **not created automatically**. Turn on **Attach on drop: On**
  in the toolbar (or press `A`) while Contact mode is on. Dragging a hand or
  foot IK target handle of the active body over another body then shows a
  ghost preview marker, an offset preview and a green/red reach state in the
  footer. Releasing on a reachable preview creates the contact in one undo
  step; releasing elsewhere, `Esc`, or turning off Contact mode leaves the
  limb free. Unreachable previews are red and do not create contacts.
- At most one contact is kept per IK chain. A second attach on an already
  contacted chain is refused; use **Re-pin**, **Remove** or **Resume** instead
  of silently replacing it. Deleting a body removes every contact that
  references it.
- An active contact is held by IK: moving, rotating or scaling either body (or
  editing its bones/shape) re-solves the attached limb so its palm or sole
  stays on the same surface point. Contacts remain active even when
  **Contact mode** is turned off; the toggle only controls the marker display
  and the extra interaction handles.
- Dragging an active contact's IK target handle slides the contact over the
  other body's surface (raycast under the pointer). If the pointer leaves the
  partner surface, the contact is **paused automatically** and the limb
  continues moving freely with the drag. Hold `Alt` while starting the drag to
  remove the contact and move the limb freely instead.
- **Pause / Resume** (`P` or toolbar / Contacts panel) temporarily disables the
  IK constraint without deleting the contact or its anchor. A paused contact
  keeps its marker (gray) and all limb controls work freely, including FK bone
  rotation. **Resume** snaps the limb back to the anchor; if it cannot reach,
  the marker turns red and the IK stops at maximum extension.
- **Re-pin contact** (toolbar or Contacts panel) lets you click a new point on
  the partner body's surface. It replaces the anchor, restores the contact to
  active and solves the IK to the new point; `Esc` cancels re-pinning.
- The **Contacts** panel lists every contact with its state (`Active`,
  `Paused`, `Out of reach`). For the selected contact it offers Pause/Resume,
  Re-pin, Remove, **Clearance** (a signed offset in meters along the surface
  normal, adjustable with a slider or number field), **Flip** (reverse the
  offset side), and a **Contact point** preset (`Palm`, `Wrist`, `Knuckles` for
  arms; `Sole / midfoot`, `Ankle`, `Ball / toe` for legs) plus custom X/Y/Z
  offset in limb-local meters. Clearance changes preview live and are recorded
  as one undo step on release.
- Clicking a contact marker selects that contact and opens its details in the
  panel. Marker colours show state: green active, gray paused, yellow/light
  gray selected, cyan hover, red when out of reach. The ghost preview is green
  when reachable and red when out of reach.
- A selected contact can be removed with **Remove contact**, `Delete` or
  `Backspace`. `Ctrl+Z` / `Ctrl+Y` restore contacts, pause state, clearance,
  contact-point offsets and anchors together with the pose. `Esc` cancels a
  contact preview, slide, attachment drag or re-pin pick.

The default hand contact point is derived from the wrist and knuckle bones and
the default foot point from the foot/ball bones. New arms and legs use separate
default clearance values; the offset and limb-local contact point remain fully
editable. Contacts are stored as optional `contacts` in the hidden `pose_data`
widget with optional `enabled`, `a.local_offset`, signed `b.offset` and
`b.normal_sign` fields; older scenes without the new fields load with active
contacts, zero local offset and their saved offset. The `contact_mode` editor
toggle is stored alongside `control_visibility`; the `Attach on drop` arming is
session-only and always starts off. Contact mode supports skinned mesh surfaces
(MHR bodies) and one-way limb-to-surface anchors; it is not a physics or
collision solver, does not add joint limits, and does not automatically resolve
interpenetration between torsos/limbs. Use Pause/Resume, free dragging,
Clearance, Flip, Contact point offsets and Re-pin to fix overlaps manually
(for example when legs wrap around another body's hips). Hand orientation
relative to the surface normal is still adjusted with the wrist/finger
controls.

### Node preview vs. editor window

- The node widget is a **live preview** rendered from the **output camera**.
  Camera movement on the node changes the output camera:
  - left-drag: orbit camera,
  - right-drag: pan camera,
  - wheel: zoom.
- The node preview bar also contains the output camera controls: **FOV**
  (slider and number field), **Reset view**, **Save view** and **Load view**.
  They operate only on the node's output camera. Changing the output camera
  updates the node preview, all rendered outputs and the projected OpenPose
  data; it does not create pose edit history entries.
- The **editor window** is a large modal dialog with a small margin around it;
  the dimmed ComfyUI workflow remains visible in that margin but cannot be
  interacted with. It cannot be moved or resized. Click the dimmed margin,
  press `Esc`, or use the `×` button to close it. Closing the window keeps the
  scene, selection and undo/redo history; reopening it restores the same state.
  Only one editor window is open per node.
- The editor viewport fills the editor workspace and adapts to the window area
  rather than the node output proportions. The **width** / **height** widgets
  control only the framing of the node preview and the rendered outputs.
- The editor window is a **pose-editing workspace**. It has no camera setup
  inputs (no FOV, save/load camera or reset camera controls). Its viewport uses
  a transient local navigation camera initialized from the current output
  camera view when the window opens:
  - left-drag: orbit the editor view,
  - middle-drag: pan the editor view,
  - wheel: zoom the editor view.
  Moving the editor view affects only the editor viewport; it does not change
  the node's output camera, the node preview, `pose_data`, the projected
  OpenPose data, history or the render capture. The local view is discarded
  when the window closes, and reopening starts again from the current output
  camera view.
- The **width** / **height** widgets and the node's output camera define the
  final framing used by all rendered outputs. The editor view is only for
  inspecting and editing the pose from any angle.
- **FOV**, **Save view** and **Load view** belong to the node's output camera.
  **Reset view** resets the node's output camera to the default framing.
- Keyboard shortcuts `W` (move), `E` (rotate) and `R` (scale) work in the editor
  window while the 3D viewport has focus. Typing in number fields does not
  trigger them. A tool is used only on the selected object: coordinates and
  handles never silently switch the gizmo to another object. IK targets, IK
  poles and the pelvis support move (pelvis also supports scale); bones support
  rotate and scale; the root supports all three. `F` frames the selection in
  the editor view without moving the output camera. Hold `Shift` while dragging
  to snap (2 cm, 5 degrees or 0.05 scale for the gizmo; 2 cm for direct IK
  handle moves). `Ctrl+Z` (or `Cmd+Z`) undoes and `Ctrl+Shift+Z` /
  `Ctrl+Y` redoes the pose edit history while focus is in the editor; these
  shortcuts are handled by the editor and do not trigger ComfyUI workflow
  undo. Text and number fields keep their native text undo, and an active drag
  must be released or cancelled first.
- **Point groups:** the toolbar **Fingers**, **Toes** and **Jaw** buttons
  toggle optional control points for the selected body. **Fingers** hides
  finger joint markers while leaving the wrist and arm IK handles available;
  **Toes** hides the foot-ball / toe markers while leaving leg IK targets
  available; **Jaw** hides the mouth-opening control. The setting is editor
  visibility only (it does not alter the pose, OpenPose or rendered passes).
  If the currently selected control is hidden it is deselected. The three
  switches are saved with the scene as optional `control_visibility` in
  `pose_data`; toggling them is not an undo/redo entry. Older scenes load
  with all groups shown.
- **Direct IK editing:** press and drag a green target or purple pole to move
  it in the view-facing plane through the control. Axis arrows remain available
  for constrained moves. Drag target moves its pole with it as before.
- **Mirror X:** the toolbar button (or `M`) toggles mirror-linked editing for
  the active body. Arm edits are mirrored across the torso/chest sagittal
  plane (the common parent of the left/right arm chains) and leg edits across
  the pelvis sagittal plane, so twisting or bending the torso moves the arm
  mirror plane with it instead of keeping it fixed to the whole-body root.
  The whole-body root still carries both planes when the character itself is
  moved or rotated. Edits to paired
  limbs, hands/fingers, IK targets and IK poles are reflected onto the opposite
  side; the side first touched drives the other one. Rotations are mirrored
  relative to the rest pose and hierarchy, and IK remains enabled/disabled
  consistently on both sides. Toggling does not overwrite an existing pose;
  the first edit symmetrises only the affected pair (and its opposite IK
  chain). Centre controls (root, pelvis, spine, neck, head) are not copied.
  Paired bone scale is disabled while Mirror X is on because it changes
  proportions rather than pose; body shape and root size remain shared. The
  setting is stored per body as optional `mirror_x` in `pose_data` and older
  scenes load with it off.
- Only the selected body's joints, IK handles and root ring are shown and
  pickable, so overlapping or closely placed bodies do not clutter the view.
  Select another body in the model tree or click its body mesh to switch the
  visible control set to it (a mesh click also selects the nearest bone).
  Hover, selection and opposite-partner highlights use control markers with
  minimum screen size and a larger pixel hit area. Re-clicking the same pixel
  quickly cycles overlapping controls of the selected body (for example a
  wrist joint stacked under an IK target).
- Pressing `Esc` while dragging cancels that gesture and restores the pose from
  before the drag. Otherwise `Esc` closes the window as before. One drag is one
  undo step; the scene widget is serialised when the drag ends rather than on
  every pointer move.
- Importing poses, adding bodies and `Reset pose` refresh the model tree and
  shape panels in the open window and the live preview in the node. Loading
  poses from inputs fits only the editor's local view to the imported bodies;
  it leaves the node's output camera unchanged.
- Undo/redo in the editor restores the edited poses and scene settings, keeps
  the node's current output camera and saved camera view unchanged, preserves
  the Mirror X preference and keeps the selected control/tool when that control
  still exists (otherwise it falls back to the body root).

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
- **layout** - `side_by_side` or `camera`. Imported characters always use the
  female MHR body preset; use the shape sliders in the editor to adjust them.
- **pose_data** - hidden scene state, including the node's output camera, saved
  camera view, optional `contacts` (with pause, clearance and contact-point
  data) and the editor's `contact_mode` toggle.
- **render_data** - hidden browser capture.

## Outputs

- **images** - the rendered scene.
- **openpose** - COCO-18 OpenPose image for both bodies.
- **depth** - normalized depth pass.
- **normal** - normal pass.
- **color_id** - flat body-color pass.
- **region painter** - `TOYXYZ_REGION_PAINTER` transport with a stable body-ID
  map and per-body metadata (ID, label, color, name) for the current scene.
  Connect it to a compatible region painter consumer such as **ComfyCouple
  Region Painter** from `comfyui_toyxyz_test_nodes`. The transport follows the
  node's width/height and scene changes; it is captured together with the image
  passes during queue.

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
  say the editor is ready, then queue from the same tab. A headless/API queue
  cannot produce `render_data`. Capture no longer requires the editor window
  to stay open during queue.
- **"Refresh the 3D Pose Editor Min and queue again to capture body regions"** -
  the `render_data` capture is from an older frontend version that did not
  include the region-painter transport. Hard-refresh the page (Ctrl+F5) and
  queue again. If **region painter** is connected to a consumer from an older
  pack, make sure that consumer expects `TOYXYZ_REGION_PAINTER`.
- **The imported mesh differs from the SAM preview** - expected in bent poses
  because the editor asset does not implement MHR pose correctives.

## Credits

- 3D Pose Editor, MHR body assets and browser renderer:
  [comfyui_toyxyz_test_nodes](https://github.com/toyxyz/ComfyUI_toyxyz_test_nodes).
- SAM 3D Body and MHR data:
  [ComfyUI-SAM3DBody](https://github.com/PozzettiAndrea/ComfyUI-SAM3DBody).
