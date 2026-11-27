# Person Tag Nodes

The Person Tag nodes create, combine, and read categorized character tags for
[Pose Gallery Min](pose_gallery.md). Use them when one `person_tag_X` input
should carry several named groups, such as `Boy/Girl`, `Character`, `Position`,
and `Appearance`. Plain text tags remain supported for older records.

Create categories with **Person Tag Category Min** or **Person Tag Switch Min**,
connect their **ENTRY** outputs to **Person Tags Bundle Min**, then connect the
bundle's **PERSON_TAG** output to `person_tag_0`, `person_tag_1`, … in Pose
Gallery Min. The same output can be connected to `general_tags` to describe the
whole record. Use **Person Tag Extract Min** when a later node needs one
category as text or a boolean.

Tag and category text is trimmed. Commas and line breaks in tag text are
normalized to `, `.

## Person Tag Category Min

![Person Tag Category Min node in ComfyUI](img/person_tag_category_node.png)

Creates one named tag category. Use it for text-only groups such as `Character`,
`Position`, or `Appearance`. The category key is set by **category_key**, not by
the node title; leave it empty to use `Tags`.

### Inputs

- **category_key** (STRING, default: `""`) — Category name. Whitespace is
  trimmed; an empty value uses `Tags`.
- **tags** (STRING) — Tag text for the category.

### Outputs

- **TAGS** (STRING) — Cleaned tag text. Use it directly in prompts or other
  string inputs.
- **CATEGORY** (STRING) — The resolved category key.
- **ENTRY** (DICT) — A one-entry dictionary such as
  `{"Appearance": "blue hair, twintails"}`. Connect it to
  Person Tags Bundle Min.

## Person Tag Switch Min

![Person Tag Switch Min node in ComfyUI](img/person_tag_switch_node.png)

Creates a category whose tags and boolean state depend on **value**. Use it for
categories such as `Boy/Girl`.

### Inputs

- **value** (BOOLEAN, default: `true`) — Selects **true_tags** when enabled and
  **false_tags** when disabled.
- **true_tags** (STRING, default: `1girl`) — Tags returned when **value** is
  true.
- **false_tags** (STRING, default: `1boy`) — Tags returned when **value** is
  false.
- **category_key** (STRING, default: `""`) — Category name. An empty value uses
  `Boy/Girl`.

### Outputs

- **TAGS** (STRING) — Cleaned selected tags.
- **BOOLEAN** (BOOLEAN) — The current **value**.
- **CATEGORY** (STRING) — The resolved category key.
- **ENTRY** (DICT) — A dictionary entry that stores both `tags` and the
  explicit `bool`, such as
  `{"Boy/Girl": {"tags": "1girl", "bool": true}}`.

The boolean is stored explicitly, so it remains available even when the selected
tag text is empty. The gallery shows `On` or `Off` for such entries.

## Person Tags Bundle Min

![Person Tags Bundle Min node in ComfyUI](img/person_tags_bundle_node.png)

Combines category entries for one character into a single JSON bundle for Pose
Gallery Min.

### Inputs

- **entries** — Dynamic DICT inputs (`entry_0`, `entry_1`, …). Connect one
  **ENTRY** output to each input. Up to 100 entries are available; inputs
  without a connected value are ignored. If two entries use the same category
  key, the entry with the higher index wins.

### Outputs

- **PERSON_TAG** (STRING) — A JSON object containing all connected categories,
  or an empty string when no entries are connected. Connect it to
  `person_tag_0`, `person_tag_1`, … or to `general_tags` in Pose Gallery Min.

For example, connecting `Boy/Girl`, `Character`, and `Appearance` entries
produces:

```json
{
  "Boy/Girl": {
    "tags": "1girl",
    "bool": true
  },
  "Character": "hatsune miku",
  "Appearance": "aqua hair, twintails"
}
```

Person Tags Bundle Min accepts dictionary entries only. For plain text tags
without categories, connect a **TAGS** output directly to a `person_tag_X`
input in Pose Gallery Min.

## Person Tag Extract Min

![Person Tag Extract Min node in ComfyUI](img/person_tag_extract_node.png)

Reads one category from a person tag bundle. Use it when a later node needs only
the tags or boolean from a specific category.

### Inputs

- **person_tag** (STRING, optional) — A JSON bundle from Person Tags Bundle Min,
  or legacy plain tag text.
- **category_key** (STRING, default: `""`) — Category to read. Matching is
  exact first, then case-insensitive.
- **default_value** (STRING) — Text returned when the category is missing.

### Outputs

- **TAGS** (STRING) — The category's tag text, or **default_value** when the
  category is missing.
- **BOOLEAN** (BOOLEAN) — The stored boolean for the category. When the input is
  text or the category is missing, it is inferred from the returned text.
- **FOUND** (BOOLEAN) — `true` when the category was found in the bundle or
  legacy text was accepted; otherwise `false`.

For legacy records, **person_tag** may be plain text instead of JSON. Leave
**category_key** empty, or use `Position`, `Tags`, `person_tag`, or `*`, to
return the whole text. With another category key, the node returns
**default_value** and **FOUND** is `false`.

Boolean inference treats values such as `true`, `1`, `yes`, `1girl`, `girl`, and
`female` as true. It also treats a comma-separated part equal to `1girl` as true
when no part is `1boy`.

## Example workflow

1. Create an `Appearance` category with **Person Tag Category Min** and connect
   its **ENTRY** to `entry_0` on **Person Tags Bundle Min**.
2. Add a `Boy/Girl` switch with **Person Tag Switch Min** and connect its
   **ENTRY** to `entry_1`.
3. Connect **PERSON_TAG** to `person_tag_0` in [Pose Gallery Min](pose_gallery.md)
   and run the workflow.
4. Save the record. The gallery details show `Person 1` with each category, and
   search matches category names and tag values.
5. To use one category later, connect the same bundle to
   **Person Tag Extract Min** and set **category_key** to that category.
