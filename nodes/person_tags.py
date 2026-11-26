"""Categorized person tag nodes.

A person tag bundle is a JSON object mapping category names to either plain
tag text or a ``{"tags": ..., "bool": ...}`` entry for boolean switches. The
bundle is passed as a plain string to Pose Gallery's ``person_tag_X`` inputs.
"""

import json
import re

from comfy_api.latest import io


_CATEGORY_DISPLAY_NAME = "Person Tag Category Min"
_SWITCH_DISPLAY_NAME = "Person Tag Switch Min"
_BUNDLE_DISPLAY_NAME = "Person Tags Bundle Min"
_EXTRACT_DISPLAY_NAME = "Person Tag Extract Min"

_TRUE_VALUES = {"true", "1", "yes", "1girl", "girl", "female"}


# ── Bundle helpers ────────────────────────────────────────────────────────────

def _clean_tag_text(text: str) -> str:
    """Trim whitespace and normalize commas/newlines in tag text."""
    parts = []
    for raw_part in re.split(r"[,\n\r]+", str(text or "")):
        part = " ".join(raw_part.split())
        if part:
            parts.append(part)
    return ", ".join(parts)


def _infer_bool(text: str) -> bool:
    """Infer a boolean state from tag text (e.g. ``1girl`` -> True)."""
    normalized = str(text or "").strip().casefold()
    if not normalized:
        return False
    if normalized in _TRUE_VALUES:
        return True
    parts = [part.strip() for part in normalized.split(",")]
    return "1girl" in parts and "1boy" not in parts


def _normalize_entries(parsed: dict) -> dict[str, dict]:
    """Normalize a raw tag-bundle dictionary into typed entries."""
    if parsed.get("__mincore_person_tags__") and isinstance(
        parsed.get("entries"), dict
    ):
        parsed = parsed["entries"]

    entries: dict[str, dict] = {}
    for key, value in parsed.items():
        if not isinstance(key, str) or not key.strip():
            continue
        if isinstance(value, dict) and (
            "tags" in value or "value" in value or "bool" in value
        ):
            tags_text = _clean_tag_text(
                value.get("tags", value.get("value", ""))
            )
            has_explicit_bool = isinstance(value.get("bool"), bool)
            bool_value = (
                value["bool"] if has_explicit_bool else _infer_bool(tags_text)
            )
        elif isinstance(value, bool):
            tags_text = "true" if value else "false"
            has_explicit_bool = True
            bool_value = value
        else:
            tags_text = _clean_tag_text(
                "" if value is None else str(value)
            )
            has_explicit_bool = False
            bool_value = _infer_bool(tags_text)
        entries[key] = {
            "tags": tags_text,
            "bool": bool_value,
            "has_explicit_bool": has_explicit_bool,
        }
    return entries


def parse_person_tag_bundle(raw: str) -> tuple[dict[str, dict], bool]:
    """Parse a person tag bundle into normalized entries.

    Returns ``(entries, is_json)``. ``is_json`` is False when ``raw`` is not a
    JSON object, which keeps legacy plain-text tags working.
    """
    if not isinstance(raw, str) or not raw.strip().startswith("{"):
        return {}, False
    try:
        parsed = json.loads(raw)
    except (TypeError, ValueError):
        return {}, False
    if not isinstance(parsed, dict):
        return {}, False
    return _normalize_entries(parsed), True


def serialize_person_tag_bundle(entries: dict[str, dict]) -> str:
    """Serialize normalized entries into a compact JSON bundle string."""
    if not entries:
        return ""
    payload: dict[str, str | dict] = {}
    for key, entry in entries.items():
        if entry.get("has_explicit_bool"):
            payload[key] = {
                "tags": str(entry.get("tags", "")),
                "bool": bool(entry.get("bool", False)),
            }
        else:
            payload[key] = str(entry.get("tags", ""))
    return json.dumps(payload, ensure_ascii=False)


# ── Prompt / title helpers ────────────────────────────────────────────────────

def _hidden_prompt(cls) -> dict:
    """Return the prompt dict from the node's hidden inputs, if available."""
    hidden = getattr(cls, "hidden", None)
    prompt = getattr(hidden, "prompt", None)
    return prompt if isinstance(prompt, dict) else {}


def _prompt_node_data(cls, node_id) -> dict:
    """Return this node's entry from the hidden prompt."""
    prompt = _hidden_prompt(cls)
    node = prompt.get(str(node_id))
    if not isinstance(node, dict):
        node = prompt.get(node_id)
    return node if isinstance(node, dict) else {}


def _prompt_meta_title(cls, node_id) -> str:
    """Return the node title stored in the prompt metadata."""
    meta = _prompt_node_data(cls, node_id).get("_meta")
    if not isinstance(meta, dict):
        return ""
    return str(meta.get("title") or "").strip()


def _resolve_category_key(
    cls,
    category_key,
    node_title,
    fallback_key: str,
    default_display_name: str,
) -> str:
    """Resolve the category key from explicit input, widget, or node title."""
    if isinstance(category_key, str) and category_key.strip():
        return category_key.strip()
    if isinstance(node_title, str) and node_title.strip():
        title = node_title.strip()
        if title != default_display_name:
            return title
    unique_id = str(getattr(getattr(cls, "hidden", None), "unique_id", "") or "")
    meta_title = _prompt_meta_title(cls, unique_id)
    if meta_title and meta_title != default_display_name:
        return meta_title
    return fallback_key


def _ordered_entry_values(values) -> list[tuple[str, object]]:
    """Return autogrow category entries ordered by their numeric suffix."""
    if not isinstance(values, dict):
        return []
    indexed: dict[int, object] = {}
    for key, value in values.items():
        leaf = str(key).rsplit(".", 1)[-1]
        match = re.fullmatch(r"entry_(\d+)", leaf)
        if match:
            indexed[int(match.group(1))] = value
    return [
        (f"entry_{index}", indexed[index])
        for index in sorted(indexed)
        if indexed[index] is not None
    ]


# ── Nodes ─────────────────────────────────────────────────────────────────────

class MinCore_PersonTagCategory(io.ComfyNode):
    """Create a named tag category entry for a character."""

    @classmethod
    def define_schema(cls) -> io.Schema:
        return io.Schema(
            node_id="MinCore_PersonTagCategory",
            display_name=_CATEGORY_DISPLAY_NAME,
            category="Min-Core",
            description=(
                "Create a named tag category entry for a character. Uses the "
                "node title as the category key unless overridden."
            ),
            search_aliases=[
                "character tag category",
                "person tag",
                "pose gallery tag",
            ],
            inputs=[
                io.String.Input(
                    "tags",
                    default="",
                    multiline=True,
                    tooltip="Tags for this category.",
                ),
                io.String.Input(
                    "category_key",
                    default="",
                    multiline=False,
                    tooltip=(
                        "Optional category key override. Leave blank to use "
                        "this node's title."
                    ),
                ),
                io.String.Input(
                    "node_title",
                    default="",
                    socketless=True,
                    tooltip=(
                        "Internal: current node title, synced by the frontend."
                    ),
                ),
            ],
            outputs=[
                io.String.Output(
                    "TAGS",
                    tooltip="Raw tag text for direct use in prompt workflows.",
                ),
                io.String.Output(
                    "CATEGORY",
                    tooltip="Resolved category key for this entry.",
                ),
                io.Dict.Output(
                    "ENTRY",
                    tooltip=(
                        "Category key/value dictionary for Person Tags "
                        "Bundle Min."
                    ),
                ),
            ],
            hidden=[io.Hidden.unique_id, io.Hidden.prompt],
        )

    @classmethod
    def fingerprint_inputs(
        cls,
        tags="",
        category_key="",
        node_title="",
        **kwargs,
    ):
        unique_id = str(
            getattr(getattr(cls, "hidden", None), "unique_id", "") or ""
        )
        meta_title = _prompt_meta_title(cls, unique_id)
        return "\x1f".join(
            [str(tags), str(category_key), str(node_title), meta_title]
        )

    @classmethod
    def execute(
        cls,
        tags="",
        category_key="",
        node_title="",
    ) -> io.NodeOutput:
        tags_text = _clean_tag_text(tags)
        key = _resolve_category_key(
            cls,
            category_key,
            node_title,
            fallback_key="Tags",
            default_display_name=_CATEGORY_DISPLAY_NAME,
        )
        category_entry = {key: tags_text}
        return io.NodeOutput(tags_text, key, category_entry)


class MinCore_PersonTagSwitch(io.ComfyNode):
    """Boolean tag switch (e.g. Boy/Girl) with tags and JSON outputs."""

    @classmethod
    def define_schema(cls) -> io.Schema:
        return io.Schema(
            node_id="MinCore_PersonTagSwitch",
            display_name=_SWITCH_DISPLAY_NAME,
            category="Min-Core",
            description=(
                "Boolean tag switch (e.g. Boy/Girl) that outputs matching "
                "tags, the boolean state, and category JSON outputs."
            ),
            search_aliases=[
                "boy girl switch",
                "gender tag switch",
                "person tag bool",
            ],
            inputs=[
                io.Boolean.Input(
                    "value",
                    default=True,
                    tooltip=(
                        "Selects true_tags when enabled or false_tags when "
                        "disabled."
                    ),
                ),
                io.String.Input(
                    "true_tags",
                    default="1girl",
                    multiline=False,
                    tooltip="Tags output when value is True.",
                ),
                io.String.Input(
                    "false_tags",
                    default="1boy",
                    multiline=False,
                    tooltip="Tags output when value is False.",
                ),
                io.String.Input(
                    "category_key",
                    default="",
                    multiline=False,
                    tooltip=(
                        "Optional category key override. Leave blank to use "
                        "this node's title (defaults to 'Boy/Girl')."
                    ),
                ),
                io.String.Input(
                    "node_title",
                    default="",
                    socketless=True,
                    tooltip=(
                        "Internal: current node title, synced by the frontend."
                    ),
                ),
            ],
            outputs=[
                io.String.Output(
                    "TAGS",
                    tooltip="Selected tags based on the boolean value.",
                ),
                io.Boolean.Output(
                    "BOOLEAN",
                    tooltip="The boolean state.",
                ),
                io.String.Output(
                    "CATEGORY",
                    tooltip="Resolved category key for this entry.",
                ),
                io.Dict.Output(
                    "ENTRY",
                    tooltip=(
                        "Category key/value dictionary for Person Tags "
                        "Bundle Min."
                    ),
                ),
            ],
            hidden=[io.Hidden.unique_id, io.Hidden.prompt],
        )

    @classmethod
    def fingerprint_inputs(
        cls,
        value=True,
        true_tags="1girl",
        false_tags="1boy",
        category_key="",
        node_title="",
        **kwargs,
    ):
        unique_id = str(
            getattr(getattr(cls, "hidden", None), "unique_id", "") or ""
        )
        meta_title = _prompt_meta_title(cls, unique_id)
        return "\x1f".join(
            [
                str(bool(value)),
                str(true_tags),
                str(false_tags),
                str(category_key),
                str(node_title),
                meta_title,
            ]
        )

    @classmethod
    def execute(
        cls,
        value=True,
        true_tags="1girl",
        false_tags="1boy",
        category_key="",
        node_title="",
    ) -> io.NodeOutput:
        bool_value = bool(value)
        selected = true_tags if bool_value else false_tags
        selected_tags = _clean_tag_text(selected)
        key = _resolve_category_key(
            cls,
            category_key,
            node_title,
            fallback_key="Boy/Girl",
            default_display_name=_SWITCH_DISPLAY_NAME,
        )
        category_entry = {key: {"tags": selected_tags, "bool": bool_value}}
        return io.NodeOutput(
            selected_tags,
            bool_value,
            key,
            category_entry,
        )


class MinCore_PersonTagsBundle(io.ComfyNode):
    """Combine multiple tag categories for one person into one JSON bundle."""

    @classmethod
    def define_schema(cls) -> io.Schema:
        entry_template = io.Autogrow.TemplatePrefix(
            io.Dict.Input("entry", optional=True),
            prefix="entry_",
            min=0,
            max=100,
        )
        return io.Schema(
            node_id="MinCore_PersonTagsBundle",
            display_name=_BUNDLE_DISPLAY_NAME,
            category="Min-Core",
            description=(
                "Combine multiple tag categories for a single person into one "
                "JSON bundle for Pose Gallery Min."
            ),
            search_aliases=[
                "person tags combiner",
                "character tags bundle",
                "pose gallery person",
            ],
            inputs=[
                io.Autogrow.Input(
                    "entries",
                    template=entry_template,
                    optional=True,
                    tooltip=(
                        "One category entry (key + value) per input. Connect "
                        "ENTRY outputs from Person Tag Category Min or "
                        "Person Tag Switch Min."
                    ),
                ),
            ],
            outputs=[
                io.String.Output(
                    "PERSON_TAG",
                    tooltip=(
                        "Combined JSON bundle of tag categories for one person."
                    ),
                ),
            ],
        )

    @classmethod
    def execute(cls, entries=None) -> io.NodeOutput:
        combined: dict[str, dict] = {}
        for _name, value in _ordered_entry_values(entries):
            if not isinstance(value, dict):
                continue
            combined.update(_normalize_entries(value))

        return io.NodeOutput(serialize_person_tag_bundle(combined))


class MinCore_PersonTagExtract(io.ComfyNode):
    """Extract a specific tag category from a person tag bundle."""

    @classmethod
    def define_schema(cls) -> io.Schema:
        return io.Schema(
            node_id="MinCore_PersonTagExtract",
            display_name=_EXTRACT_DISPLAY_NAME,
            category="Min-Core",
            description=(
                "Extract a specific tag category from a person tag JSON "
                "bundle. Uses the node title as the category key unless "
                "overridden."
            ),
            search_aliases=[
                "extract person tag",
                "unpack character tags",
                "pose gallery extract",
            ],
            inputs=[
                io.String.Input(
                    "person_tag",
                    default="",
                    optional=True,
                    force_input=True,
                    tooltip=(
                        "Person tag JSON bundle (or legacy plain text) for a "
                        "single character."
                    ),
                ),
                io.String.Input(
                    "category_key",
                    default="",
                    multiline=False,
                    tooltip=(
                        "Category key to extract. Leave blank to use this "
                        "node's title."
                    ),
                ),
                io.String.Input(
                    "default_value",
                    default="",
                    multiline=True,
                    tooltip=(
                        "Fallback text returned when the category is not "
                        "present in the bundle."
                    ),
                ),
                io.String.Input(
                    "node_title",
                    default="",
                    socketless=True,
                    tooltip=(
                        "Internal: current node title, synced by the frontend."
                    ),
                ),
            ],
            outputs=[
                io.String.Output(
                    "TAGS",
                    tooltip=(
                        "Extracted tag text for the category, or default_value "
                        "if missing."
                    ),
                ),
                io.Boolean.Output(
                    "BOOLEAN",
                    tooltip=(
                        "Extracted or inferred boolean value (False when "
                        "missing)."
                    ),
                ),
                io.Boolean.Output(
                    "FOUND",
                    tooltip=(
                        "True if the category key was present in the person "
                        "tag data."
                    ),
                ),
            ],
            hidden=[io.Hidden.unique_id, io.Hidden.prompt],
        )

    @classmethod
    def fingerprint_inputs(
        cls,
        person_tag="",
        category_key="",
        default_value="",
        node_title="",
        **kwargs,
    ):
        unique_id = str(
            getattr(getattr(cls, "hidden", None), "unique_id", "") or ""
        )
        meta_title = _prompt_meta_title(cls, unique_id)
        return "\x1f".join(
            [
                str(person_tag),
                str(category_key),
                str(default_value),
                str(node_title),
                meta_title,
            ]
        )

    @classmethod
    def execute(
        cls,
        person_tag="",
        category_key="",
        default_value="",
        node_title="",
    ) -> io.NodeOutput:
        target_key = _resolve_category_key(
            cls,
            category_key,
            node_title,
            fallback_key="",
            default_display_name=_EXTRACT_DISPLAY_NAME,
        )
        raw_text = str(person_tag or "")
        entries, is_json = parse_person_tag_bundle(raw_text)

        if is_json:
            entry = entries.get(target_key)
            if entry is None and target_key.strip():
                wanted = target_key.strip().casefold()
                for key, value in entries.items():
                    if key.strip().casefold() == wanted:
                        entry = value
                        break
            if entry is not None:
                return io.NodeOutput(
                    str(entry.get("tags", "")),
                    bool(entry.get("bool", False)),
                    True,
                )
            fallback = _clean_tag_text(default_value)
            return io.NodeOutput(fallback, _infer_bool(fallback), False)

        if raw_text.strip() and target_key.strip().casefold() in {
            "position",
            "tags",
            "person_tag",
            "*",
            "",
        }:
            legacy_text = _clean_tag_text(raw_text)
            return io.NodeOutput(legacy_text, _infer_bool(legacy_text), True)

        fallback = _clean_tag_text(default_value)
        return io.NodeOutput(fallback, _infer_bool(fallback), False)
