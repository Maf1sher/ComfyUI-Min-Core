"""3D Pose Editor Min: browser-rendered multi-body pose editor node."""

from __future__ import annotations

import base64
import io as std_io
import json

import cv2
import numpy as np
import torch
from PIL import Image

from comfy_api.latest import io

# COCO-18 OpenPose palette and ControlNet's 17 drawn connections.  The same
# factual layout is used by the original editor and by controlnet_aux.
OPENPOSE_COLORS = [
    (255, 0, 0),
    (255, 85, 0),
    (255, 170, 0),
    (255, 255, 0),
    (170, 255, 0),
    (85, 255, 0),
    (0, 255, 0),
    (0, 255, 85),
    (0, 255, 170),
    (0, 255, 255),
    (0, 170, 255),
    (0, 85, 255),
    (0, 0, 255),
    (85, 0, 255),
    (170, 0, 255),
    (255, 0, 255),
    (255, 0, 170),
    (255, 0, 85),
]
OPENPOSE_LIMBS = [
    (1, 2),
    (1, 5),
    (2, 3),
    (3, 4),
    (5, 6),
    (6, 7),
    (1, 8),
    (8, 9),
    (9, 10),
    (1, 11),
    (11, 12),
    (12, 13),
    (1, 0),
    (0, 14),
    (14, 16),
    (0, 15),
    (15, 17),
]

EMPTY_SCENE = (
    '{"version":1,"selected_body_id":null,"floor_visible":true,'
    '"outline_enabled":false,'
    '"camera":{"position":[0,1.2,5.2],"target":[0,0.95,0],"fov":36},'
    '"lighting":{"direction":[-2,3,2]},'
    '"bodies":[],'
    '"openpose":{"version":2,"width":768,"height":1024,"people":[]}}'
)


def _black_image(width: int, height: int) -> torch.Tensor:
    canvas = np.zeros((height, width, 3), dtype=np.float32)
    return torch.from_numpy(canvas).unsqueeze(0)


def _validate_keypoints(points, person_index: int) -> None:
    if not isinstance(points, list) or len(points) != 18:
        raise ValueError(f"OpenPose person {person_index + 1} does not contain exactly 18 COCO landmarks.")
    for point in points:
        if point is None:
            continue
        if (
            not isinstance(point, list)
            or len(point) != 2
            or not all(isinstance(value, (int, float)) and not isinstance(value, bool) for value in point)
            or not np.isfinite(point).all()
            or abs(float(point[0])) > 1e7
            or abs(float(point[1])) > 1e7
        ):
            raise ValueError(f"OpenPose person {person_index + 1} contains an invalid landmark.")


def draw_openpose(payload, width: int, height: int) -> torch.Tensor:
    """Rasterize editor-projected COCO-18 landmarks without any pose detector."""
    if payload is None:
        return _black_image(width, height)
    if not isinstance(payload, dict) or payload.get("version") not in (1, 2):
        raise ValueError("Invalid OpenPose data. Refresh the 3D Pose Editor and queue again.")
    if (payload.get("width"), payload.get("height")) != (width, height):
        raise ValueError("OpenPose resolution differs from the node width/height. Refresh the editor.")

    people = [payload] if payload["version"] == 1 else payload.get("people")
    if not isinstance(people, list) or len(people) > 256:
        raise ValueError("Invalid OpenPose body list.")

    all_points = []
    for person_index, person in enumerate(people):
        points = person.get("keypoints") if isinstance(person, dict) else None
        _validate_keypoints(points, person_index)
        all_points.append(points)

    canvas = np.zeros((height, width, 3), dtype=np.uint8)
    radius = max(1, round(4 * min(width, height) / 512))
    for points in all_points:
        for (start, end), color in zip(OPENPOSE_LIMBS, OPENPOSE_COLORS):
            a, b = points[start], points[end]
            if a is None or b is None:
                continue
            delta = np.array(b, dtype=np.float64) - np.array(a, dtype=np.float64)
            length = float(np.linalg.norm(delta))
            if length < 1e-6:
                continue
            center = tuple(int(value) for value in (np.array(a) + np.array(b)) / 2)
            angle = int(np.degrees(np.arctan2(delta[1], delta[0])))
            polygon = cv2.ellipse2Poly(center, (max(1, int(length / 2)), radius), angle, 0, 360, 1)
            cv2.fillConvexPoly(canvas, polygon, tuple(int(channel * 0.6) for channel in color))
        for point, color in zip(points, OPENPOSE_COLORS):
            if point is not None:
                cv2.circle(canvas, (int(point[0]), int(point[1])), radius, color, thickness=-1)

    return torch.from_numpy(canvas.astype(np.float32) / 255.0).unsqueeze(0)


def decode_browser_pass(encoded, width: int, height: int, name: str) -> torch.Tensor:
    if (
        not isinstance(encoded, str)
        or not encoded.startswith("data:image/png;base64,")
        or len(encoded) > 100_000_000
    ):
        raise ValueError(f"No valid browser {name} capture. Open the 3D Pose Editor and queue again.")
    try:
        raw = base64.b64decode(encoded.split(",", 1)[1], validate=True)
        with Image.open(std_io.BytesIO(raw)) as source:
            if source.size != (width, height):
                raise ValueError(f"{name} size differs from the node settings. Queue again.")
            rgb = np.asarray(source.convert("RGB"), dtype=np.float32) / 255.0
    except ValueError:
        raise
    except Exception as exc:
        raise ValueError(f"Cannot decode browser {name} capture: {exc}") from exc
    return torch.from_numpy(rgb.copy()).unsqueeze(0)


class MinCore_Pose3DEditor(io.ComfyNode):
    @classmethod
    def define_schema(cls) -> io.Schema:
        return io.Schema(
            node_id="MinCore_Pose3DEditor",
            display_name="3D Pose Editor Min",
            category="Min-Core",
            description=(
                "Edits two SAM 3D Body poses in one browser 3D scene. "
                "Use 'Load poses from inputs' to import the connected SAM outputs. "
                "Requires the comfyui_toyxyz_test_nodes 3D editor assets."
            ),
            inputs=[
                io.Int.Input(
                    "width",
                    default=768,
                    min=64,
                    max=4096,
                    step=8,
                    socketless=True,
                ),
                io.Int.Input(
                    "height",
                    default=1024,
                    min=64,
                    max=4096,
                    step=8,
                    socketless=True,
                ),
                io.String.Input(
                    "pose_data",
                    default=EMPTY_SCENE,
                    multiline=False,
                    socketless=True,
                ),
                io.String.Input(
                    "render_data",
                    default="",
                    multiline=False,
                    socketless=True,
                ),
                io.Custom("SAM3D_MULTI_OUTPUT").Input(
                    "multi_pose_a",
                    display_name="Pose A",
                    optional=True,
                    lazy=True,
                    tooltip="SAM 3D Body multi output for character A.",
                ),
                io.Custom("SAM3D_MULTI_OUTPUT").Input(
                    "multi_pose_b",
                    display_name="Pose B",
                    optional=True,
                    lazy=True,
                    tooltip="SAM 3D Body multi output for character B.",
                ),
                io.Combo.Input(
                    "body_a",
                    options=["female", "male"],
                    default="female",
                    display_name="Body A",
                    socketless=True,
                    tooltip="MHR body preset used when importing Pose A.",
                ),
                io.Combo.Input(
                    "body_b",
                    options=["female", "male"],
                    default="female",
                    display_name="Body B",
                    socketless=True,
                    tooltip="MHR body preset used when importing Pose B.",
                ),
                io.Combo.Input(
                    "layout",
                    options=["side_by_side", "camera"],
                    default="side_by_side",
                    display_name="Layout",
                    socketless=True,
                    tooltip="Body arrangement used when importing poses.",
                ),
                io.Float.Input(
                    "spacing",
                    default=1.2,
                    min=0.1,
                    max=10.0,
                    step=0.05,
                    display_name="Side-by-side spacing",
                    socketless=True,
                    tooltip="Distance between bodies for the side_by_side layout.",
                ),
            ],
            outputs=[
                io.Image.Output(display_name="images"),
                io.Image.Output(display_name="openpose"),
                io.Image.Output(display_name="depth"),
                io.Image.Output(display_name="normal"),
                io.Image.Output(display_name="color_id"),
            ],
        )

    @classmethod
    def check_lazy_status(cls, **kwargs) -> list[str]:
        # The SAM inputs are only traced by the frontend importer.  A normal
        # editor queue must not execute the heavy SAM branches.
        return []

    @classmethod
    def execute(
        cls,
        width: int,
        height: int,
        pose_data: str,
        render_data: str,
        body_a: str = "female",
        body_b: str = "female",
        layout: str = "side_by_side",
        spacing: float = 1.2,
        multi_pose_a=None,
        multi_pose_b=None,
    ) -> io.NodeOutput:
        try:
            pose = json.loads(pose_data)
        except ValueError as exc:
            raise ValueError("Invalid 3D Pose Editor scene JSON.") from exc
        if not isinstance(pose, dict) or pose.get("version") != 1:
            raise ValueError("Open the 3D Pose Editor Min and render the current scene before executing.")

        if not isinstance(render_data, str) or len(render_data) > 300_000_000:
            raise ValueError("Invalid browser capture bundle.")
        if not render_data.strip():
            raise ValueError(
                "The 3D Pose Editor render capture is missing. Open the 3D Pose Editor Min "
                "so its browser UI is loaded, hard-refresh the ComfyUI page after restarting "
                "the server (Ctrl+F5), then queue again."
            )
        try:
            bundle = json.loads(render_data)
        except ValueError as exc:
            raise ValueError(
                "The 3D Pose Editor render capture is missing or invalid. Open the editor, "
                "hard-refresh the ComfyUI page after restarting the server (Ctrl+F5), and queue again."
            ) from exc
        if not isinstance(bundle, dict) or bundle.get("version") != 1:
            raise ValueError("Invalid browser capture bundle. Open the editor and queue again.")

        image, depth, normal, color_id = (
            decode_browser_pass(bundle.get(name), width, height, name)
            for name in ("render", "depth", "normal", "color_id")
        )

        bodies = pose.get("bodies")
        empty_scene = isinstance(bodies, list) and not bodies
        openpose_payload = pose.get("openpose")
        if openpose_payload is None and not empty_scene:
            raise ValueError("The 3D Pose Editor scene has no projected OpenPose data. Queue again.")
        openpose = draw_openpose(openpose_payload, width, height)

        return io.NodeOutput(image, openpose, depth, normal, color_id)
