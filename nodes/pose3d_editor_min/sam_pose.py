"""Convert SAM 3D Body person data into 3D Pose Editor MHR payloads.

The 3D Pose Editor expects local MHR bone transforms: 127 joints with local
position/quaternion/scale, a parent array, and 45 identity coefficients.

SAM 3D Body's estimator exposes the raw pose parameters and camera/global
outputs, but not the 204-value ``mhr_model_params`` vector that the original
Toyxyz importer consumes.  This module reconstructs that vector exactly from
the raw parameters and the small head buffers stored in the SAM checkpoint,
then applies the same MHR parameter transform the editor uses.

Nothing here imports ComfyUI-SAM3DBody.  The SAM3DBody processing node may run
inside an isolated comfy-env worker, so only its serialized output and the
model files are available here.
"""

from __future__ import annotations

import gc
import logging
import os
import threading
from dataclasses import dataclass
from typing import Any

import numpy as np
import torch

log = logging.getLogger("mincore.pose3d")

# These are the MHR 127-joint LOD1 invariants used by the embedded editor body.
_EXPECTED_PARAM_TRANSFORM = (889, 249)
_EXPECTED_JOINTS = 127
_EXPECTED_FEATURE_SLOTS = 7  # translation(3) + euler(3) + scale(1)

_HAND_DOFS_IN_ORDER = np.array([3, 1, 1, 3, 1, 1, 3, 1, 1, 3, 1, 1, 2, 3, 1, 1], dtype=np.int64)

_BUFFER_KEYS = (
    "scale_mean",
    "scale_comps",
    "hand_pose_mean",
    "hand_pose_comps",
    "hand_joint_idxs_left",
    "hand_joint_idxs_right",
)

_HEAD_PREFIXES = ("head_pose.", "model.head_pose.", "sam_3d_body.head_pose.")
_MHR_PREFIXES = ("mhr.", "model.mhr.", "sam_3d_body.mhr.")

_buffer_cache: dict[tuple[str, int, int], dict[str, np.ndarray]] = {}
_buffer_cache_lock = threading.Lock()
_rig_cache: dict[tuple[str, int, int], dict[str, np.ndarray]] = {}
_rig_cache_lock = threading.Lock()


class PoseConversionError(ValueError):
    """A clear, user-facing conversion error."""


@dataclass(frozen=True)
class SamPoseSource:
    """Small tensors needed to convert one SAM3DBody checkpoint."""

    buffers: dict[str, np.ndarray]
    rig: dict[str, np.ndarray]
    description: str


def _as_numpy(value: Any, dtype=np.float32) -> np.ndarray:
    if isinstance(value, torch.Tensor):
        value = value.detach().float().cpu().numpy()
    # Always copy: JIT tensor storage may be released after the small rig
    # tensors are extracted, and person arrays should never be mutated in place.
    return np.array(value, dtype=dtype, copy=True)


def _finite(array: np.ndarray, name: str) -> np.ndarray:
    if not np.isfinite(array).all():
        raise PoseConversionError(f"{name} contains non-finite values.")
    return array


def _require(person: dict[str, Any], name: str) -> Any:
    value = person.get(name)
    if value is None:
        raise PoseConversionError(f"Person is missing required SAM field '{name}'.")
    return value


def _cache_key(path: str) -> tuple[str, int, int]:
    resolved = os.path.abspath(path)
    stat = os.stat(resolved)
    return resolved, int(stat.st_mtime_ns), int(stat.st_size)


def _first_existing(*paths: str | None) -> str | None:
    for path in paths:
        if path and os.path.isfile(path):
            return os.path.abspath(path)
    return None


def _default_sam_checkpoint() -> str | None:
    candidates: list[str] = []
    try:
        import folder_paths

        try:
            candidates.append(folder_paths.get_full_path("sam3dbody", "model.safetensors") or "")
        except Exception:
            pass
        try:
            candidates.append(folder_paths.get_full_path("detection", "sam_3d_body_dinov3_bf16.safetensors") or "")
        except Exception:
            pass
        candidates.append(os.path.join(folder_paths.models_dir, "sam3dbody", "model.safetensors"))
        candidates.append(os.path.join(folder_paths.models_dir, "detection", "sam_3d_body_dinov3_bf16.safetensors"))
    except Exception:
        pass
    return _first_existing(*candidates)


def _default_mhr_model() -> str | None:
    candidates: list[str] = []
    try:
        import folder_paths

        candidates.append(os.path.join(folder_paths.models_dir, "sam3dbody", "assets", "mhr_model.pt"))
        candidates.append(os.path.join(folder_paths.models_dir, "detection", "mhr_model.pt"))
        candidates.append(os.path.join(folder_paths.models_dir, "detection", "assets", "mhr_model.pt"))
    except Exception:
        pass
    return _first_existing(*candidates)


def _weights_from_checkpoint(path: str, prefixes: tuple[str, ...], names: tuple[str, ...]) -> dict[str, np.ndarray] | None:
    try:
        from safetensors import safe_open
    except Exception as exc:  # pragma: no cover - ComfyUI always bundles safetensors
        raise PoseConversionError("safetensors is required to read SAM 3D Body head buffers.") from exc

    try:
        with safe_open(path, framework="pt", device="cpu") as handle:
            available = set(handle.keys())
            result: dict[str, np.ndarray] = {}
            for name in names:
                key = next((prefix + name for prefix in prefixes if prefix + name in available), None)
                if key is None:
                    return None
                result[name] = _as_numpy(handle.get_tensor(key))
            return result
    except PoseConversionError:
        raise
    except Exception as exc:
        raise PoseConversionError(f"Cannot read SAM 3D Body checkpoint '{path}': {exc}") from exc


def load_head_buffers(ckpt_path: str) -> dict[str, np.ndarray]:
    """Read the small MHR head buffers without loading the 2.1 GB checkpoint."""
    key = _cache_key(ckpt_path)
    with _buffer_cache_lock:
        cached = _buffer_cache.get(key)
        if cached is not None:
            return cached

        values = None
        last_error: Exception | None = None
        for prefixes in _HEAD_PREFIXES:
            try:
                values = _weights_from_checkpoint(ckpt_path, (prefixes,), _BUFFER_KEYS)
            except PoseConversionError as exc:
                last_error = exc
                continue
            if values is not None:
                break
        if values is None:
            if last_error is not None:
                raise last_error
            raise PoseConversionError(
                f"Unsupported SAM 3D Body checkpoint '{ckpt_path}': expected head_pose.* MHR buffers."
            )

        expected = {
            "scale_mean": (68,),
            "scale_comps": (28, 68),
            "hand_pose_mean": (54,),
            "hand_pose_comps": (54, 54),
            "hand_joint_idxs_left": (27,),
            "hand_joint_idxs_right": (27,),
        }
        for name, shape in expected.items():
            value = values[name]
            if value.shape != shape:
                raise PoseConversionError(
                    f"Unsupported SAM 3D Body checkpoint '{ckpt_path}': {name} has shape {value.shape}, expected {shape}."
                )
            if name != "hand_joint_idxs_left" and name != "hand_joint_idxs_right":
                _finite(value, name)

        # The runtime SAM3DBody model replaces hand_pose_comps with identity
        # before inference.  Preserve that behavior even if a future checkpoint
        # stores a different matrix.  Read and report the mismatch, then use
        # the runtime value.
        identity = np.eye(54, dtype=np.float32)
        if not np.allclose(values["hand_pose_comps"], identity, atol=1e-5):
            log.warning(
                "SAM 3D Body checkpoint %s has non-identity hand_pose_comps; "
                "using identity to match SAM runtime behavior.",
                ckpt_path,
            )
        values["hand_pose_comps"] = identity
        values["hand_joint_idxs_left"] = values["hand_joint_idxs_left"].astype(np.int64)
        values["hand_joint_idxs_right"] = values["hand_joint_idxs_right"].astype(np.int64)

        _buffer_cache[key] = values
        return values


def _rig_from_jit_module(module: Any) -> dict[str, np.ndarray] | None:
    """Extract rig tensors from either the JIT or the core MHR wrapper."""
    try:
        character = getattr(module, "character_torch", None)
        if character is not None:
            transform = getattr(getattr(character, "parameter_transform", None), "parameter_transform", None)
            skeleton = getattr(character, "skeleton", None)
            if transform is not None and skeleton is not None:
                return {
                    "param_transform": _as_numpy(transform),
                    "offsets": _as_numpy(getattr(skeleton, "joint_translation_offsets")),
                    "prerotations": _as_numpy(getattr(skeleton, "joint_prerotations")),
                    "parents": _as_numpy(getattr(skeleton, "joint_parents"), dtype=np.int64),
                }

        transform = getattr(module, "param_transform", None)
        if transform is not None:
            return {
                "param_transform": _as_numpy(transform),
                "offsets": _as_numpy(getattr(module, "skel_joint_translation_offsets")),
                "prerotations": _as_numpy(getattr(module, "skel_joint_prerotations")),
                "parents": _as_numpy(getattr(module, "skel_joint_parents"), dtype=np.int64),
            }
    except Exception:
        return None
    return None


def _validate_rig(rig: dict[str, np.ndarray], description: str) -> dict[str, np.ndarray]:
    for name in ("param_transform", "offsets", "prerotations", "parents"):
        if name not in rig:
            raise PoseConversionError(f"{description}: missing MHR rig tensor '{name}'.")

    transform = np.asarray(rig["param_transform"], dtype=np.float32)
    offsets = np.asarray(rig["offsets"], dtype=np.float32)
    prerotations = np.asarray(rig["prerotations"], dtype=np.float32)
    parents = np.asarray(rig["parents"], dtype=np.int64)

    if transform.shape != _EXPECTED_PARAM_TRANSFORM:
        raise PoseConversionError(
            f"{description}: unsupported MHR param_transform shape {transform.shape}; "
            f"expected {_EXPECTED_PARAM_TRANSFORM} (MHR LOD1)."
        )
    if offsets.shape != (127, 3) or prerotations.shape != (127, 4) or parents.shape != (127,):
        raise PoseConversionError(
            f"{description}: unsupported MHR skeleton shapes "
            f"offsets={offsets.shape}, prerotations={prerotations.shape}, parents={parents.shape}."
        )
    if parents[0] != -1 or parents[1] != 0:
        raise PoseConversionError(f"{description}: unsupported MHR joint order (parents[0:2] != [-1, 0]).")
    # Translation offsets are stored in centimetres; converted positions are
    # multiplied by 0.01 below.  The root offset is approximately 92.399 cm.
    if (
        abs(float(offsets[1, 1]) * 0.01 - 0.92398697) > 0.01
        or abs(float(offsets[1, 0]) * 0.01) > 0.01
        or abs(float(offsets[1, 2]) * 0.01) > 0.01
    ):
        raise PoseConversionError(f"{description}: unsupported MHR rest skeleton offsets (LOD mismatch).")
    for name, value in (("param_transform", transform), ("offsets", offsets), ("prerotations", prerotations)):
        _finite(value, name)

    return {
        "param_transform": transform,
        "offsets": offsets,
        "prerotations": prerotations,
        "parents": parents,
    }


def _rig_from_safetensors(path: str) -> dict[str, np.ndarray] | None:
    from safetensors import safe_open

    try:
        with safe_open(path, framework="pt", device="cpu") as handle:
            available = set(handle.keys())
            names = ("param_transform", "skel_joint_translation_offsets", "skel_joint_prerotations", "skel_joint_parents")
            values: dict[str, np.ndarray] = {}
            for name in names:
                key = next((prefix + name for prefix in _MHR_PREFIXES if prefix + name in available), None)
                if key is None:
                    return None
                dtype = np.int64 if name == "skel_joint_parents" else np.float32
                values[name] = _as_numpy(handle.get_tensor(key), dtype=dtype)
        return {
            "param_transform": values["param_transform"],
            "offsets": values["skel_joint_translation_offsets"],
            "prerotations": values["skel_joint_prerotations"],
            "parents": values["skel_joint_parents"],
        }
    except Exception:
        return None


def load_mhr_rig(mhr_path: str | None, ckpt_path: str | None = None) -> dict[str, np.ndarray]:
    """Load and cache the four small MHR rig tensors.

    Preferred source is the installed ``mhr_model.pt`` JIT.  The core SAM
    checkpoint contains byte-identical ``mhr.*`` tensors and is used as a
    fallback if the JIT cannot be loaded.
    """
    candidates: list[tuple[str, str]] = []
    if mhr_path and os.path.isfile(mhr_path):
        candidates.append(("JIT", mhr_path))
    if ckpt_path and os.path.isfile(ckpt_path):
        candidates.append(("safetensors", ckpt_path))
    core = _default_sam_checkpoint()
    if core and (not ckpt_path or os.path.abspath(core) != os.path.abspath(ckpt_path)):
        candidates.append(("safetensors", core))
    if not candidates:
        raise PoseConversionError(
            "Cannot locate an MHR rig. Connect the SAM 3D Body model loader or place mhr_model.pt in models/sam3dbody/assets."
        )

    # Use the first candidate as the cache key; the actual source may fall back.
    cache_path = candidates[0][1]
    key = _cache_key(cache_path)
    with _rig_cache_lock:
        cached = _rig_cache.get(key)
        if cached is not None:
            return cached

        last_error: Exception | None = None
        for kind, path in candidates:
            try:
                rig = None
                if kind == "JIT":
                    try:
                        module = torch.jit.load(path, map_location="cpu")
                        try:
                            rig = _rig_from_jit_module(module)
                        finally:
                            del module
                            gc.collect()
                    except Exception as exc:
                        last_error = exc
                else:
                    rig = _rig_from_safetensors(path)
                if rig is not None:
                    validated = _validate_rig(rig, f"MHR rig ({kind}: {path})")
                    _rig_cache[key] = validated
                    return validated
            except PoseConversionError as exc:
                last_error = exc
            except Exception as exc:
                last_error = exc

        if last_error is not None:
            raise PoseConversionError(f"Cannot load a compatible MHR rig: {last_error}") from last_error
        raise PoseConversionError("Cannot load a compatible MHR rig from the available SAM/MHR files.")


def compact_cont_to_model_params_hand(hand_cont: np.ndarray) -> np.ndarray:
    """Convert 54 continuous hand parameters into 27 MHR model parameters.

    Mirrors the 3-DOF/1-DOF layout used by SAM 3D Body's MHR head:
    3-DOF entries use the 6D rotation representation, 1-DOF entries use atan2.
    """
    cont = np.asarray(hand_cont, dtype=np.float32).reshape(-1)
    if cont.shape != (54,):
        raise PoseConversionError(f"hand_pose_params must contain 54 values per hand, got {cont.shape}.")

    mask_cont_three = np.concatenate([np.ones(2 * int(k), dtype=bool) * (int(k) == 3) for k in _HAND_DOFS_IN_ORDER])
    mask_cont_one = np.concatenate(
        [np.ones(2 * int(k), dtype=bool) * (int(k) in (1, 2)) for k in _HAND_DOFS_IN_ORDER]
    )
    mask_model_three = np.concatenate([np.ones(int(k), dtype=bool) * (int(k) == 3) for k in _HAND_DOFS_IN_ORDER])
    mask_model_one = np.concatenate(
        [np.ones(int(k), dtype=bool) * (int(k) in (1, 2)) for k in _HAND_DOFS_IN_ORDER]
    )

    three = cont[mask_cont_three].reshape(-1, 6)
    x_raw = three[:, :3]
    y_raw = three[:, 3:]
    x_axis = x_raw / np.maximum(np.linalg.norm(x_raw, axis=-1, keepdims=True), 1e-12)
    z_axis = np.cross(x_axis, y_raw)
    z_axis = z_axis / np.maximum(np.linalg.norm(z_axis, axis=-1, keepdims=True), 1e-12)
    y_axis = np.cross(z_axis, x_axis)
    matrix = np.stack([x_axis, y_axis, z_axis], axis=-1)

    sy = np.sqrt(matrix[:, 0, 0] ** 2 + matrix[:, 1, 0] ** 2)
    singular = sy < 1e-6
    singular_f = singular.astype(np.float32)
    euler_x = np.arctan2(matrix[:, 2, 1], matrix[:, 2, 2])
    euler_y = np.arctan2(-matrix[:, 2, 0], sy)
    euler_z = np.arctan2(matrix[:, 1, 0], matrix[:, 0, 0])
    euler_x_s = np.arctan2(-matrix[:, 1, 2], matrix[:, 1, 1])
    euler_y_s = np.arctan2(-matrix[:, 2, 0], sy)
    euler_z_s = np.zeros_like(euler_x)
    euler = np.stack(
        [
            euler_x * (1 - singular_f) + euler_x_s * singular_f,
            euler_y * (1 - singular_f) + euler_y_s * singular_f,
            euler_z * (1 - singular_f) + euler_z_s * singular_f,
        ],
        axis=-1,
    ).reshape(-1)

    one = cont[mask_cont_one].reshape(-1, 2)
    angle = np.arctan2(one[:, -2], one[:, -1])

    result = np.zeros(27, dtype=np.float32)
    result[mask_model_three] = euler
    result[mask_model_one] = angle
    return result


def _euler_xyz_to_quat(euler: np.ndarray) -> np.ndarray:
    c = np.cos(euler * 0.5).T
    s = np.sin(euler * 0.5).T
    cr, cp, cy = c
    sr, sp, sy = s
    return np.stack(
        [
            sr * cp * cy - cr * sp * sy,
            cr * sp * cy + sr * cp * sy,
            cr * cp * sy - sr * sp * cy,
            cr * cp * cy + sr * sp * sy,
        ],
        axis=1,
    ).astype(np.float32)


def _multiply_pre_rotation(prerotations: np.ndarray, quaternions: np.ndarray) -> np.ndarray:
    # Hamilton product: pre-rotation * Euler rotation, matching SAM's MHR head.
    xyz = (
        prerotations[:, 3:4] * quaternions[:, :3]
        + quaternions[:, 3:4] * prerotations[:, :3]
        + np.cross(prerotations[:, :3], quaternions[:, :3])
    )
    w = prerotations[:, 3] * quaternions[:, 3] - np.sum(prerotations[:, :3] * quaternions[:, :3], axis=1)
    quat = np.column_stack([xyz, w]).astype(np.float32)
    norms = np.linalg.norm(quat, axis=1, keepdims=True)
    if np.any(norms < 1e-8):
        raise PoseConversionError("MHR produced an invalid zero quaternion.")
    return quat / norms


def reconstruct_model_params(person: dict[str, Any], buffers: dict[str, np.ndarray]) -> np.ndarray:
    """Return the 204-value MHR model parameter vector for one person."""
    existing = person.get("mhr_model_params")
    if existing is not None:
        params = _as_numpy(existing).reshape(-1)
        if params.shape != (204,):
            raise PoseConversionError(f"mhr_model_params has shape {params.shape}, expected (204,).")
        return _finite(params, "mhr_model_params")

    body_pose = _as_numpy(_require(person, "body_pose_params")).reshape(-1)
    if body_pose.shape[0] < 130:
        raise PoseConversionError(
            f"body_pose_params has {body_pose.shape[0]} values, expected at least 130."
        )
    body_pose = _finite(body_pose[:130], "body_pose_params")

    global_rot = _as_numpy(_require(person, "global_rot")).reshape(-1)
    if global_rot.shape != (3,):
        raise PoseConversionError(f"global_rot has shape {global_rot.shape}, expected (3,).")
    _finite(global_rot, "global_rot")

    scale_params = _as_numpy(_require(person, "scale_params")).reshape(-1)
    if scale_params.shape != (28,):
        raise PoseConversionError(f"scale_params has shape {scale_params.shape}, expected (28,).")
    _finite(scale_params, "scale_params")

    scales = buffers["scale_mean"] + scale_params @ buffers["scale_comps"]
    if scales.shape != (68,):
        raise PoseConversionError(f"Reconstructed scales have shape {scales.shape}, expected (68,).")
    _finite(scales, "scale parameters")

    full = np.concatenate([np.zeros(3, dtype=np.float32), global_rot, body_pose]).astype(np.float32)
    if full.shape != (136,):
        raise PoseConversionError(f"Reconstructed full pose has shape {full.shape}, expected (136,).")

    hand_pose = person.get("hand_pose_params")
    if hand_pose is not None:
        hand = _as_numpy(hand_pose).reshape(-1)
        if hand.shape != (108,):
            raise PoseConversionError(f"hand_pose_params has shape {hand.shape}, expected (108,).")
        _finite(hand, "hand_pose_params")

        hand_mean = buffers["hand_pose_mean"]
        hand_comps = np.eye(54, dtype=np.float32)  # SAM runtime override
        left = compact_cont_to_model_params_hand(hand_mean + hand[:54] @ hand_comps)
        right = compact_cont_to_model_params_hand(hand_mean + hand[54:] @ hand_comps)
        left_indices = buffers["hand_joint_idxs_left"]
        right_indices = buffers["hand_joint_idxs_right"]
        if left_indices.shape != (27,) or right_indices.shape != (27,):
            raise PoseConversionError("Invalid MHR hand joint index buffers.")
        if left_indices.max(initial=-1) >= full.shape[0] or right_indices.max(initial=-1) >= full.shape[0]:
            raise PoseConversionError("MHR hand joint indices are outside the full pose vector.")
        full[left_indices] = left
        full[right_indices] = right

    model_params = np.concatenate([full, scales]).astype(np.float32)
    if model_params.shape != (204,):
        raise PoseConversionError(f"Reconstructed model parameters have shape {model_params.shape}, expected (204,).")
    return _finite(model_params, "model parameters")


def local_transforms(model_params: np.ndarray, rig: dict[str, np.ndarray]) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    transform = rig["param_transform"]
    offsets = rig["offsets"]
    prerotations = rig["prerotations"]

    padded = np.concatenate([model_params, np.zeros(45, dtype=np.float32)]).astype(np.float32)
    joints = (transform @ padded).reshape(_EXPECTED_JOINTS, _EXPECTED_FEATURE_SLOTS).astype(np.float32)
    quaternion = _multiply_pre_rotation(prerotations, _euler_xyz_to_quat(joints[:, 3:6]))
    position = ((joints[:, :3] + offsets) * 0.01).astype(np.float32)
    scale = np.exp2(joints[:, 6]).astype(np.float32)

    if position.shape != (127, 3) or quaternion.shape != (127, 4) or scale.shape != (127,):
        raise PoseConversionError("MHR produced unexpected local transform shapes.")
    _finite(position, "joint positions")
    _finite(quaternion, "joint quaternions")
    _finite(scale, "joint scales")
    if np.any(scale <= 1e-6) or np.any(scale > 1000):
        raise PoseConversionError("MHR produced out-of-range joint scales.")
    return position, quaternion, scale


def _quat_to_matrix(quat: np.ndarray) -> np.ndarray:
    x, y, z, w = quat.T
    xx, yy, zz = x * x, y * y, z * z
    xy, xz, yz = x * y, x * z, y * z
    wx, wy, wz = w * x, w * y, w * z
    return np.stack(
        [
            np.stack([1 - 2 * (yy + zz), 2 * (xy - wz), 2 * (xz + wy)], axis=-1),
            np.stack([2 * (xy + wz), 1 - 2 * (xx + zz), 2 * (yz - wx)], axis=-1),
            np.stack([2 * (xz - wy), 2 * (yz + wx), 1 - 2 * (xx + yy)], axis=-1),
        ],
        axis=-2,
    ).astype(np.float32)


def _quat_rotate(quat: np.ndarray, vector: np.ndarray) -> np.ndarray:
    xyz = quat[:3]
    w = quat[3]
    t = 2.0 * np.cross(xyz, vector)
    return vector + w * t + np.cross(xyz, t)


def forward_kinematics(
    position: np.ndarray, quaternion: np.ndarray, scale: np.ndarray, parents: np.ndarray
) -> tuple[np.ndarray, np.ndarray]:
    global_position = np.zeros_like(position, dtype=np.float64)
    global_quaternion = np.zeros_like(quaternion, dtype=np.float64)
    global_scale = np.zeros_like(scale, dtype=np.float64)
    local_position = position.astype(np.float64)
    local_quaternion = quaternion.astype(np.float64)
    local_scale = scale.astype(np.float64)

    for index in range(_EXPECTED_JOINTS):
        parent = int(parents[index])
        if parent < 0:
            global_position[index] = local_position[index]
            global_quaternion[index] = local_quaternion[index]
            global_scale[index] = local_scale[index]
            continue
        parent_quat = global_quaternion[parent]
        global_position[index] = global_position[parent] + _quat_rotate(
            parent_quat, local_position[index] * global_scale[parent]
        )
        qx, qy, qz, qw = parent_quat
        lx, ly, lz, lw = local_quaternion[index]
        global_quaternion[index] = np.array(
            [
                qw * lx + qx * lw + qy * lz - qz * ly,
                qw * ly - qx * lz + qy * lw + qz * lx,
                qw * lz + qx * ly - qy * lx + qz * lw,
                qw * lw - qx * lx - qy * ly - qz * lz,
            ]
        )
        global_scale[index] = global_scale[parent] * local_scale[index]

    return global_position, global_quaternion


def validate_against_sam(
    position: np.ndarray,
    quaternion: np.ndarray,
    scale: np.ndarray,
    parents: np.ndarray,
    person: dict[str, Any],
) -> None:
    """Catch MHR/SAM version mismatches before importing a wrong pose."""
    sam_positions = person.get("pred_joint_coords")
    sam_rotations = person.get("pred_global_rots")
    if sam_positions is None or sam_rotations is None:
        return

    sam_positions = _as_numpy(sam_positions)
    sam_rotations = _as_numpy(sam_rotations)
    if sam_positions.shape != (127, 3) or sam_rotations.shape != (127, 3, 3):
        raise PoseConversionError(
            f"Unexpected SAM joint arrays: pred_joint_coords={sam_positions.shape}, "
            f"pred_global_rots={sam_rotations.shape}."
        )

    global_position, global_quaternion = forward_kinematics(position, quaternion, scale, parents)
    expected_position = sam_positions.astype(np.float64) * np.array([1.0, -1.0, -1.0])
    position_error = float(np.max(np.abs(global_position - expected_position)))
    rotation_error = float(np.max(np.abs(_quat_to_matrix(global_quaternion) - sam_rotations)))
    if position_error > 0.03:
        raise PoseConversionError(
            "Reconstructed MHR pose does not match the SAM joint positions "
            f"(max position error {position_error:.4f} m). "
            "The SAM3DBody or MHR version may be unsupported."
        )
    if rotation_error > 0.05:
        # SAM's final hand-refinement pass reruns MHR but does not write the
        # rerun joint_global_rots back into the person dict.  The stored
        # pred_global_rots can therefore be stale for refined hand/wrist
        # joints while pred_joint_coords and pred_vertices use the final pose.
        # Joint positions remain a reliable consistency check; rotations are
        # advisory at runtime (the exact JIT-state comparison is a dev test).
        log.debug(
            "SAM pred_global_rots differ from reconstructed MHR rotations "
            "(max matrix error %.4f); likely refined hand/wrist joints. "
            "Positions match within %.4f m.",
            rotation_error,
            position_error,
        )


def _validate_shape(person: dict[str, Any]) -> np.ndarray:
    shape = _as_numpy(_require(person, "shape_params")).reshape(-1)
    if shape.shape != (45,):
        raise PoseConversionError(f"shape_params has shape {shape.shape}, expected (45,).")
    _finite(shape, "shape_params")
    if np.any(np.abs(shape) > 64):
        raise PoseConversionError("shape_params exceeds the 3D Pose Editor's supported coefficient range.")
    return shape


def _validate_cam_t(person: dict[str, Any]) -> list[float] | None:
    cam_t = person.get("pred_cam_t")
    if cam_t is None:
        return None
    cam_t = _as_numpy(cam_t).reshape(-1)
    if cam_t.shape != (3,):
        raise PoseConversionError(f"pred_cam_t has shape {cam_t.shape}, expected (3,).")
    _finite(cam_t, "pred_cam_t")
    return [float(value) for value in cam_t]


def build_person_payload(
    person: dict[str, Any],
    source: SamPoseSource,
    request_id: str,
    input_label: str,
    person_index: int,
) -> dict[str, Any]:
    if not isinstance(person, dict):
        raise PoseConversionError(f"Person {person_index} is not a dictionary.")

    # Depth-based scale correction modifies pred_vertices/pred_joint_coords/cam_t
    # but not the raw pose parameters.  Reconstructing from parameters would
    # silently disagree with the saved mesh; reject instead.
    try:
        depth_factor = float(person.get("depth_scale_factor", 1.0) or 1.0)
    except (TypeError, ValueError):
        depth_factor = 1.0
    if not np.isfinite(depth_factor) or abs(depth_factor - 1.0) > 1e-6:
        raise PoseConversionError(
            "This SAM output uses depth scale correction (depth_scale_factor != 1). "
            "Disable adjust_position_from_depth for the 3D Pose Editor import."
        )

    shape = _validate_shape(person)
    model_params = reconstruct_model_params(person, source.buffers)
    position, quaternion, scale = local_transforms(model_params, source.rig)
    validate_against_sam(position, quaternion, scale, source.rig["parents"], person)

    payload = {
        "version": 1,
        "request_id": request_id,
        "source": "MHR",
        "parents": [int(value) for value in source.rig["parents"].tolist()],
        "shape": {
            "schema": "MHR.identity45.v1",
            "coefficients": [float(value) for value in shape.tolist()],
        },
        "joints": [
            {
                "position": [float(value) for value in position[index].tolist()],
                "quaternion": [float(value) for value in quaternion[index].tolist()],
                "scale": [float(scale[index])] * 3,
            }
            for index in range(_EXPECTED_JOINTS)
        ],
        "body": "female",
        "input": input_label,
        "index": int(person_index),
        "label": f"{input_label.upper()} {person_index + 1}",
    }
    cam_t = _validate_cam_t(person)
    if cam_t is not None:
        payload["cam_t"] = cam_t
    return payload


def _buffers_from_model_object(model: Any) -> dict[str, np.ndarray] | None:
    try:
        root = getattr(model, "model", model)
        head = getattr(root, "head_pose", None)
        if head is None:
            head = getattr(root, "mhr_head", None)
        if head is None:
            return None
        values = {
            "scale_mean": _as_numpy(getattr(head, "scale_mean")),
            "scale_comps": _as_numpy(getattr(head, "scale_comps")),
            "hand_pose_mean": _as_numpy(getattr(head, "hand_pose_mean")),
            "hand_pose_comps": _as_numpy(getattr(head, "hand_pose_comps")),
            "hand_joint_idxs_left": _as_numpy(getattr(head, "hand_joint_idxs_left"), dtype=np.int64),
            "hand_joint_idxs_right": _as_numpy(getattr(head, "hand_joint_idxs_right"), dtype=np.int64),
        }
        expected = {
            "scale_mean": (68,),
            "scale_comps": (28, 68),
            "hand_pose_mean": (54,),
            "hand_pose_comps": (54, 54),
            "hand_joint_idxs_left": (27,),
            "hand_joint_idxs_right": (27,),
        }
        if any(values[name].shape != shape for name, shape in expected.items()):
            return None
        values["hand_pose_comps"] = np.eye(54, dtype=np.float32)
        return values
    except Exception:
        return None


def _rig_from_model_object(model: Any) -> dict[str, np.ndarray] | None:
    try:
        root = getattr(model, "model", model)
        head = getattr(root, "head_pose", None)
        if head is None:
            head = getattr(root, "mhr_head", None)
        if head is None:
            return None
        mhr = getattr(head, "mhr", None)
        if mhr is None:
            return None
        rig = _rig_from_jit_module(mhr)
        return rig
    except Exception:
        return None


def resolve_source(model_config: Any, multi_data: dict[str, Any] | None = None) -> SamPoseSource:
    """Resolve head buffers and MHR rig from a model config/object and output paths."""
    multi_data = multi_data or {}
    mhr_path = multi_data.get("mhr_path")
    ckpt_path = None
    description = "SAM 3D Body checkpoint"

    if isinstance(model_config, dict):
        ckpt_path = model_config.get("ckpt_path")
        mhr_path = model_config.get("mhr_path") or mhr_path
    elif model_config is not None:
        buffers = _buffers_from_model_object(model_config)
        rig = _rig_from_model_object(model_config)
        if buffers is not None and rig is not None:
            return SamPoseSource(
                buffers=buffers,
                rig=_validate_rig(rig, "MHR rig from SAM model object"),
                description="SAM 3D Body model object",
            )

    ckpt_path = _first_existing(
        ckpt_path,
        mhr_path and os.path.join(os.path.dirname(os.path.dirname(mhr_path)), "model.safetensors"),
        _default_sam_checkpoint(),
    )
    if not ckpt_path:
        raise PoseConversionError(
            "Cannot locate the SAM 3D Body checkpoint. Connect the model loader or place model.safetensors in models/sam3dbody."
        )
    mhr_path = _first_existing(mhr_path, _default_mhr_model())

    buffers = load_head_buffers(ckpt_path)
    rig = load_mhr_rig(mhr_path, ckpt_path)
    return SamPoseSource(buffers=buffers, rig=rig, description=f"{description}: {ckpt_path}")


def convert_multi_output(
    multi_data: dict[str, Any],
    model_config: Any,
    request_id: str,
    input_label: str,
    remaining: int,
) -> list[dict[str, Any]]:
    if not isinstance(multi_data, dict):
        raise PoseConversionError("SAM 3D Body multi output is not a dictionary.")
    people = multi_data.get("people")
    if not isinstance(people, list) or not people:
        raise PoseConversionError("SAM 3D Body multi output contains no people.")
    if len(people) > remaining:
        raise PoseConversionError(
            f"Too many people in SAM input {input_label.upper()}: {len(people)} (limit remaining: {remaining})."
        )

    source = resolve_source(model_config, multi_data)
    payloads = []
    for index, person in enumerate(people):
        payloads.append(build_person_payload(person, source, request_id, input_label, index))
    return payloads
