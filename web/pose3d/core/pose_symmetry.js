// Left/right pose pairing and mirror math shared by the editor and tests.
// The mirror plane is X = 0 in the body's root-controller space.
import * as T from '../vendor/three/three.module.min.js';

const IDENTITY = new T.Quaternion();
const REFLECT_X = new T.Matrix4().makeScale(-1, 1, 1);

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

export function mirrorHandlePair(sourceChain, targetChain) {
    targetChain.target.position.set(-sourceChain.target.position.x, sourceChain.target.position.y, sourceChain.target.position.z);
    targetChain.pole.position.set(-sourceChain.pole.position.x, sourceChain.pole.position.y, sourceChain.pole.position.z);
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
