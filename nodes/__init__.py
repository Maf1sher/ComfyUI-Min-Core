# Register all node classes here.
# Import each node module and add its class to NODE_CLASS_LIST.
#
# Example:
#   from .my_node import MyNode
#   NODE_CLASS_LIST = [MyNode]

from .image_latch import ImageLatch
from .latent_latch import LatentLatch
from .mask_painter_latch import MaskPainterLatch
from .openpose_studio import MinCore_OpenPoseStudio
from .pose_gallery import MinCore_PoseGallery
from .pose3d_editor_min import MinCore_Pose3DEditor, MinCore_Pose3DMultiImport
from .drag_crop import DragCrop, CropInfoInterpreter
from .sdxl_unique_tags import MinCore_UniqueSDXLTags
from .image_compositor import MinCore_ImageCompositor
from .person_tags import (
    MinCore_PersonTagCategory,
    MinCore_PersonTagSwitch,
    MinCore_PersonTagsBundle,
    MinCore_PersonTagExtract,
)

NODE_CLASS_LIST = [
    ImageLatch,
    LatentLatch,
    MaskPainterLatch,
    MinCore_OpenPoseStudio,
    MinCore_PoseGallery,
    MinCore_Pose3DEditor,
    MinCore_Pose3DMultiImport,
    DragCrop,
    CropInfoInterpreter,
    MinCore_UniqueSDXLTags,
    MinCore_ImageCompositor,
    MinCore_PersonTagCategory,
    MinCore_PersonTagSwitch,
    MinCore_PersonTagsBundle,
    MinCore_PersonTagExtract,
]
