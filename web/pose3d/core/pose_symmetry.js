// Left/right pose pairing and mirror math shared by the editor and tests.
// Reflections use the anatomical sagittal plane of the torso/chest for arms
// and of the pelvis for legs, so the plane follows those frames instead of
// staying fixed to the whole-body root controller.
import * as T from '../vendor/three/three.module.min.js';

const IDENTITY = new T.Quaternion();
const REFLECT_X = new T.Matrix4().makeScale(-1, 1, 1);

function restMirrorLocal(position, quaternion) {
    const frame = new T.Matrix4().compose(position ?? new T.Vector3(), quaternion ?? IDENTITY, new T.Vector3(1, 1, 1));
    return frame.clone().invert().multiply(REFLECT_X).multiply(frame);
}

export function pairedBoneName(name) {
    if (typeof name !== 'string') return null;
    if (name.startsWith('l_')) return `r_${name.slice(2)}`;
    if (name.startsWith('r_')) return `l_${name.slice(2)}`;
    if (name.startsWith('left_')) return `right_${name.slice(9)}`;
    if (name.startsWith('right_')) return `left_${name.slice(6)}`;
    return null;
}

export function buildBonePairs(bones) {
    const byName = new Map(bones.map((bone, index) => [bone.name, index]));
    const pairs = new Map();
    for (const [index, bone] of bones.entries()) {
        const other = byName.get(pairedBoneName(bone.name));
        if (other !== undefined) pairs.set(index, other);
    }
    return pairs;
}

export function buildChainPairs(chains, boneNames) {
    const pairs = new Map();
    const nameFor = id => boneNames[id];
    for (const chain of chains) {
        const expected = chain.ids.map(id => pairedBoneName(nameFor(id)));
        if (!expected.every(Boolean)) continue;
        const other = chains.find(candidate => candidate !== chain &&
            candidate.ids.length === chain.ids.length &&
            candidate.ids.every((id, column) => nameFor(id) === expected[column]));
        if (other) pairs.set(chain, other);
    }
    return pairs;
}

export function pairedBoneIndex(body, index) {
    return body?.bonePairs?.get(index) ?? null;
}

export function mirrorChainFor(body, chain) {
    return body?.chainPairs?.get(chain) ?? null;
}

export function restMirrorForBone(bone) {
    return restMirrorLocal(bone.userData.restRootPosition, bone.userData.restWorldQuaternion);
}

// Reflect a point stored in root-controller space through the anatomical
// sagittal plane attached to frameBone (the torso/chest for arms, pelvis for
// legs). The plane follows the frame's current pose rather than the root's.
export function mirrorPointAcrossFrame(point, frameBone, rootControl) {
    if (!frameBone || frameBone === rootControl) return point.clone().set(-point.x, point.y, point.z);
    const matrix = frameBone.userData.restMirrorLocalFrame;
    if (!matrix) return point.clone().set(-point.x, point.y, point.z);
    const frameLocal = frameBone.matrixWorld.clone().invert().multiply(rootControl.matrixWorld);
    return point.clone().applyMatrix4(frameLocal).applyMatrix4(matrix).applyMatrix4(frameLocal.clone().invert());
}

export function mirrorHandlePair(sourceChain, targetChain, rootControl, frameBone = rootControl) {
    const target = mirrorPointAcrossFrame(sourceChain.target.position, frameBone, rootControl);
    const pole = mirrorPointAcrossFrame(sourceChain.pole.position, frameBone, rootControl);
    targetChain.target.position.copy(target);
    targetChain.pole.position.copy(pole);
    targetChain.lastTarget.copy(targetChain.target.position);
    targetChain.poleDistance = sourceChain.poleDistance;
}

// Mirror a local joint rotation relative to the rest pose. Conjugating a local
// delta in parent coordinates avoids assuming mirrored rest quaternions and
// keeps shared centre parents (spine, chest) from being mirrored as well.
export function mirrorBoneRotation(source, target) {
    const sourceRest = source?.userData?.restLocalQuaternion;
    const targetRest = target?.userData?.restLocalQuaternion;
    if (!sourceRest || !targetRest) return false;

    const sourceParentRest = source.parent?.isBone ? source.parent.userData.restWorldQuaternion : IDENTITY;
    const targetParentRest = target.parent?.isBone ? target.parent.userData.restWorldQuaternion : IDENTITY;
    const delta = new T.Quaternion().copy(source.quaternion).multiply(sourceRest.clone().invert());

    // C maps vectors from the source parent's rest frame to the target
    // parent's rest frame through the root-space sagittal reflection.
    const C = new T.Matrix4().makeRotationFromQuaternion(targetParentRest).transpose()
        .multiply(REFLECT_X)
        .multiply(new T.Matrix4().makeRotationFromQuaternion(sourceParentRest));
    const mirrored = C.clone()
        .multiply(new T.Matrix4().makeRotationFromQuaternion(delta))
        .multiply(C.clone().transpose());
    target.quaternion.setFromRotationMatrix(mirrored).multiply(targetRest).normalize();
    return true;
}
