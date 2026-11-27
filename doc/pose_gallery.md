# Pose Gallery Min

![Pose Gallery Min node in ComfyUI](img/pose_gallery_min_node.png)

Pose Gallery Min saves and reuses records containing pose JSON, masks, tags, and
an optional source image. Open the gallery with **Open Pose Gallery** on the
node or from its context menu. Collections help organize records and can be
managed from the gallery.

In the gallery, **Save as record** stores connected inputs and **Preview inputs**
shows them without saving or changing the current output. To use a saved record,
select it and click **Use selected record**. The gallery closes automatically
after the record is queued for use. Records can be browsed with their image,
pose, and mask layers.

General and person tags can carry categorized JSON bundles from
[Person Tag Nodes](person_tags.md). **general_tags** is a single input for the
whole record; **person_tags** has one entry per person. When a record contains
categorized bundles, the details panel groups general tags by category and
person tags by person and category, and search matches category names as well as
tag text. Gallery tiles use a flattened general-tag summary, then fall back to
person tags. Records saved before categorized general tags remain readable as
plain text.

![Pose Gallery Min gallery window](img/pose_gallery_min_gui.png)

Records are stored locally in `ComfyUI/input/mincore/pose_gallery/` and are not
embedded in workflow files. To use a workflow with saved records on another
installation, copy the gallery data there as well.

## Inputs

- **image** (IMAGE, optional) — source image for the record.
- **pose_json** (STRING, optional) — pose data used to render the OpenPose image.
- **masks** — dynamic MASK inputs (`mask_0`, `mask_1`, …).
- **general_tags** (STRING or DICT, optional) — categorized tags for the whole
  record. Connect a JSON bundle from [Person Tags Bundle Min](person_tags.md)
  for arbitrary category keys, or a tag dictionary. Non-JSON text is rejected
  when the record is saved.
- **person_tags** — dynamic STRING inputs (`person_tag_0`, `person_tag_1`, …),
  one per person in the pose JSON. Each input accepts plain tag text or a
  categorized JSON bundle from [Person Tag Nodes](person_tags.md).
- **output_source** — `inputs` uses connected values; `gallery` uses the selected
  saved record. If none is selected, the node uses connected inputs.
- **Show Image**, **Show OpenPose**, **Show Masks** — control the node preview
  only; they do not change outputs or saved records.

## Outputs

- **IMAGE** — source image.
- **OPENPOSE** — image rendered from `pose_json`.
- **POSE_JSON** — pose data.
- **MASKS** — list of masks.
- **GENERAL_TAGS** — the whole-record tag bundle as a single JSON string.
  Records saved earlier may return plain text.
- **PERSON_TAGS** — list of per-person strings. Entries may be plain text or
  JSON bundles; values are preserved as stored.

When the image or masks are missing, black/zero placeholders keep their outputs
usable. Missing tag values are returned as empty strings. Masks and person tags
use list-valued outputs rather than separate sockets.
