"""Internal sink that converts SAM 3D Body outputs into 3D Pose Editor payloads."""

from __future__ import annotations

import json
import logging

from comfy_api.latest import io

from .sam_pose import PoseConversionError, convert_multi_output

log = logging.getLogger("mincore.pose3d")

MAX_PEOPLE = 8


class MinCore_Pose3DMultiImport(io.ComfyNode):
    """Convert two SAM3D_MULTI_OUTPUT values into editor body payloads.

    This node is not meant to be used directly.  The 3D Pose Editor Min
    frontend adds it to a small, temporary prompt that contains only the SAM
    branches feeding two multi-pose outputs.  The resulting payload is returned
    through the UI history and never becomes part of the saved workflow.
    """

    @classmethod
    def define_schema(cls) -> io.Schema:
        return io.Schema(
            node_id="MinCore_Pose3DMultiImport",
            display_name="SAM 3D Pose Import (internal)",
            category="Min-Core",
            is_output_node=True,
            is_dev_only=True,
            inputs=[
                io.String.Input(
                    "request_id",
                    default="",
                    tooltip="Opaque request identifier used to match the editor import.",
                ),
                io.AnyType.Input(
                    "multi_pose_a",
                    optional=True,
                    tooltip="SAM3D_MULTI_OUTPUT for character A.",
                ),
                io.AnyType.Input(
                    "multi_pose_b",
                    optional=True,
                    tooltip="SAM3D_MULTI_OUTPUT for character B.",
                ),
                io.AnyType.Input(
                    "sam3d_model_a",
                    optional=True,
                    tooltip="Optional SAM3D_MODEL config for character A.",
                ),
                io.AnyType.Input(
                    "sam3d_model_b",
                    optional=True,
                    tooltip="Optional SAM3D_MODEL config for character B.",
                ),
            ],
            outputs=[],
        )

    @classmethod
    def fingerprint_inputs(cls, **kwargs) -> float:
        # The converter is cheap; always run it so a fresh request_id is echoed.
        return float("nan")

    @classmethod
    def execute(
        cls,
        request_id: str,
        multi_pose_a=None,
        multi_pose_b=None,
        sam3d_model_a=None,
        sam3d_model_b=None,
    ) -> io.NodeOutput:
        if multi_pose_a is None and multi_pose_b is None:
            raise ValueError(
                "Connect at least one SAM 3D Body Process Multiple output to the pose input."
            )

        request_id = str(request_id or "")
        remaining = MAX_PEOPLE
        people: list[dict] = []

        if multi_pose_a is not None:
            payloads = convert_multi_output(
                multi_pose_a, sam3d_model_a, request_id, "a", remaining
            )
            remaining -= len(payloads)
            people.extend(payloads)
        if multi_pose_b is not None:
            payloads = convert_multi_output(
                multi_pose_b, sam3d_model_b, request_id, "b", remaining
            )
            people.extend(payloads)

        if not people:
            raise ValueError("The SAM 3D Body inputs did not contain any people.")

        payload = {"version": 1, "request_id": request_id, "people": people}
        try:
            # This both validates JSON safety and strips no data; numpy values
            # and NaN are rejected before the history response is written.
            json.dumps(payload, allow_nan=False)
        except (TypeError, ValueError) as exc:
            raise PoseConversionError(f"Converted pose payload is not valid JSON: {exc}") from exc

        log.info(
            "Converted %d SAM 3D Body pose(s) for request %s (%d/%d people).",
            len(people),
            request_id or "<none>",
            len(people),
            MAX_PEOPLE,
        )
        return io.NodeOutput(ui={"mincore_sam_poses": [payload]})
