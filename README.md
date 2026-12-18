# ComfyUI-Min-Core

A personal collection of custom ComfyUI nodes created specifically for SDXL workflows. This pack focuses on adding specialized workflow-optimization tools, logic nodes, and utility wrappers that streamline the ComfyUI experience.

## Available Nodes

Below is the list of nodes included in this package. For a detailed description of each node, please click on the link to its dedicated documentation file.

* **[Image Latch](doc/image_latch.md)** — A savepoint/checkpoint mechanism specifically designed for image data. It optimizes workflows by stopping upstream execution if it already has a saved image for the given execution path.
* **[Latent Latch](doc/latent_latch.md)** — A savepoint/checkpoint mechanism specifically designed for latent data. It optimizes workflows with long generation times or multiple samplers by stopping upstream execution if it already has a saved latent for the given execution path.
* **[Mask Painter Latch](doc/mask_painter_latch.md)** — A mask painting node with latch mechanics. Paint a mask on any image using ComfyUI's native editor, with both the mask and background image persisted to disk between runs. Supports optional upstream mask input with independent block controls. Based on [NKD Mask Painter](https://github.com/Nekodificador/ComfyUI-NKD-Preview-Tools).
* **[OpenPose Studio Min](doc/openpose_studio_min.md)** — An in-browser pose editor with canvas editing, pose presets, and render-style controls. Renders the edited pose to an IMAGE, returns the filtered JSON, and outputs a POSE_KEYPOINT for DWPose/controlnet downstream nodes. Based on [ComfyUI-OpenPose-Studio](https://github.com/andreszs/comfyui-openpose-studio).
* **[Pose Gallery Min](doc/pose_gallery.md)** — Stores pose JSON, masks, tags, and an optional source image together as reusable records in local gallery collections.
* **[3D Pose Editor Min](doc/pose3d_editor_min.md)** — Combines two SAM 3D Body poses in a browser 3D editor: the node shows a live scene preview and owns the output camera (orbit/pan/zoom, FOV and saved views), while pose, shape and lighting editing happens in an openable editor window with an independent navigation view that does not change the node's output camera. Outputs the rendered passes plus a `region painter` transport for compatible region-painter nodes. The editor includes a contact mode that pins hands or feet to another body's surface and keeps the contact while either body is edited, with explicit attach previews, pause/resume, clearance and contact-point offsets, re-pinning and a contacts panel for fixing overlaps manually. The 3D editor and MHR body assets are bundled in this pack; based on the 3D Pose Editor from [comfyui_toyxyz_test_nodes](https://github.com/toyxyz/ComfyUI_toyxyz_test_nodes).
* **[Person Tag Category Min](doc/person_tags.md)** — Creates one named tag category and outputs its cleaned tags, resolved category key, and a dictionary entry for bundling.
* **[Person Tag Switch Min](doc/person_tags.md)** — A two-state tag switch for any category (for example Boy/Girl), with the selected tags, the resolved category, and a dictionary entry for bundling.
* **[Person Tags Bundle Min](doc/person_tags.md)** — Combines category entries for one character into a JSON bundle for Pose Gallery Min.
* **[Person Tag Extract Min](doc/person_tags.md)** — Extracts one category from a person tag bundle and reports whether it was found.
* **[Drag Crop Min](doc/drag_crop.md)** — An interactive UI node for cropping an image by dragging a selection box directly on the preview. Supports syncing with masks and outputs coordinate data. Based on [ComfyUI-Olm-DragCrop](https://github.com/o-l-l-i/ComfyUI-Olm-DragCrop).
* **[Crop Info → Values Min](doc/crop_info.md)** — Parses the crop JSON from Drag Crop Min into individual offsets and dimensions, plus CSV and human-readable text.
* **[Unique Tags](doc/unique_tags.md)** — Combines comma-separated tags from dynamic text inputs, removes duplicates after trimming surrounding whitespace, and returns the result with a configurable separator and optional trailing separator.
* **[Image Compositor Min](doc/image_compositor.md)** — Composites a foreground image over a movable, resizable background using an interactive editor. Supports a transparency mask for the foreground.
