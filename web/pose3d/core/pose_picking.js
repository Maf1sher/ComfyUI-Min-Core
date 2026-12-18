// Screen-space control picking and explicit target capabilities for the editor.
import * as T from '../vendor/three/three.module.min.js';
import { pairedBoneIndex } from './pose_symmetry.js';

const _world = new T.Vector3();
const _projected = new T.Vector3();
const _raycaster = new T.Raycaster();

function isShown(object) {
    for (let current = object; current; current = current.parent) {
        if (!current.visible) return false;
    }
    return true;
}

function prettyBoneName(name) {
    const text = String(name ?? 'Joint').replace(/_/g, ' ');
    return text.charAt(0).toUpperCase() + text.slice(1);
}

export function targetInfo(core, object) {
    if (!object) return null;
    const chain = object.userData?.chain;
    if (chain) {
        const pole = object.userData.kind === 'pole';
        const body = object.userData.poseBody ?? core.selectedBody;
        const anchored = !pole && !!core.isChainAnchored?.(body, chain);
        return {
            kind: pole ? 'ik-pole' : 'ik-target',
            label: `${chain.name} ${pole ? 'pole' : 'IK target'}`,
            allowed: ['translate'],
            reasons: {},
            anchored,
        };
    }
    if (object.userData?.rootController) {
        return {
            kind: 'root',
            label: 'Root (whole body)',
            allowed: ['translate', 'rotate', 'scale'],
            reasons: {},
        };
    }
    if (!object.isBone) return null;
    const pelvis = object === core.pelvisBone;
    const body = object.userData.poseBody;
    const allowed = pelvis ? ['translate', 'scale'] : ['rotate', 'scale'];
    const reasons = {};
    if (!pelvis && allowed.includes('scale') && body?.mirrorX && pairedBoneIndex(body, object.userData.index) !== null) {
        allowed.splice(allowed.indexOf('scale'), 1);
        reasons.scale = 'Paired bone scale is not mirrored; turn off Mirror X to change proportions.';
    }
    if (pelvis) reasons.rotate = 'Rotate the whole body with Root; pelvis supports move and scale.';
    return {
        kind: pelvis ? 'pelvis' : 'bone',
        label: pelvis ? 'Pelvis' : prettyBoneName(object.name),
        allowed,
        reasons,
    };
}

export function defaultModeFor(core, object) {
    const info = targetInfo(core, object);
    if (!info) return null;
    if (info.kind === 'ik-target' || info.kind === 'ik-pole' || info.kind === 'root' || info.kind === 'pelvis') return 'translate';
    return 'rotate';
}

function projectedCenter(world, camera, rect) {
    _projected.copy(world).project(camera);
    return {
        x: rect.left + (_projected.x + 1) * .5 * rect.width,
        y: rect.top + (1 - _projected.y) * .5 * rect.height,
        z: _projected.z,
    };
}

function ringDistancePx(object, camera, rect, clientX, clientY) {
    const geometry = object.geometry;
    const radius = (geometry?.parameters?.innerRadius + geometry?.parameters?.outerRadius) * .5 || .285;
    let minimum = Infinity;
    for (let step = 0; step < 32; step++) {
        const angle = step / 32 * Math.PI * 2;
        _world.set(Math.cos(angle) * radius, Math.sin(angle) * radius, 0).applyMatrix4(object.matrixWorld);
        const point = projectedCenter(_world, camera, rect);
        minimum = Math.min(minimum, Math.hypot(point.x - clientX, point.y - clientY));
    }
    return minimum;
}

export function pickControlsAt(core, clientX, clientY, canvas, camera) {
    if (!canvas || !camera || core.loading) return [];
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return [];
    camera.updateMatrixWorld(true);
    core.updateHandleScales?.(camera, rect.height);
    core.scene.updateMatrixWorld(true);

    const hits = [];
    for (const body of core.bodies) {
        const controls = [
            ...(body.markers?.children ?? []),
            ...(body.handles?.children ?? []),
            body.rootMarker,
        ];
        for (const source of controls) {
            if (!source || !isShown(source)) continue;
            source.getWorldPosition(_world);
            const center = projectedCenter(_world, camera, rect);
            if (!Number.isFinite(center.x) || center.z < -1 || center.z > 1) continue;
            const hitRadiusPx = source.userData.hitRadiusPx ?? 14;
            let score;
            if (source === body.rootMarker) {
                score = ringDistancePx(source, camera, rect, clientX, clientY) / hitRadiusPx;
            } else {
                score = Math.hypot(clientX - center.x, clientY - center.y) / hitRadiusPx;
            }
            if (score > 1) continue;
            const object = source.userData.object ?? source;
            const depth = camera.position.distanceTo(_world);
            hits.push({ object, source, score, depth, renderOrder: source.renderOrder ?? 0, body });
        }
    }
    hits.sort((a, b) => a.score - b.score || b.renderOrder - a.renderOrder || a.depth - b.depth);
    return hits;
}

export function pickBodyBoneAt(core, clientX, clientY, canvas, camera) {
    if (!canvas || !camera || core.loading) return null;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const pointer = {
        x: 2 * (clientX - rect.left) / rect.width - 1,
        y: 1 - 2 * (clientY - rect.top) / rect.height,
    };
    camera.updateMatrixWorld(true);
    _raycaster.setFromCamera(pointer, camera);
    const meshes = core.bodies.map(body => body.bodyMesh).filter(Boolean);
    if (!meshes.length) return null;
    const hit = _raycaster.intersectObjects(meshes, false).find(item => isShown(item.object) && item.face);
    if (!hit) return null;
    const mesh = hit.object;
    const body = mesh.userData.poseBody;
    if (!body) return null;

    let bestIndex = body.pelvisBone?.userData?.index ?? 0;
    let bestWeight = -1;
    const geometry = mesh.geometry;
    const skinIndex = geometry.getAttribute('skinIndex');
    const skinWeight = geometry.getAttribute('skinWeight');
    if (skinIndex && skinWeight) {
        const weights = new Map();
        for (const vertex of [hit.face.a, hit.face.b, hit.face.c]) {
            for (let channel = 0; channel < skinIndex.itemSize; channel++) {
                const index = skinIndex.getComponent(vertex, channel);
                const weight = skinWeight.getComponent(vertex, channel);
                weights.set(index, (weights.get(index) ?? 0) + weight);
            }
        }
        for (const [index, weight] of weights) {
            if (weight > bestWeight) {
                bestWeight = weight;
                bestIndex = index;
            }
        }
    }

    let bone = body.bones?.[bestIndex];
    while (bone) {
        if (body.controlMarkers?.has(bone.userData.index)) return bone;
        bone = bone.parent?.isBone ? bone.parent : null;
    }
    return body.rootControl;
}

export function pickPoseAt(core, clientX, clientY, canvas, camera) {
    const controls = pickControlsAt(core, clientX, clientY, canvas, camera);
    if (controls.length) return controls[0].object;
    return pickBodyBoneAt(core, clientX, clientY, canvas, camera);
}

export function pickContactAt(core, clientX, clientY, canvas, camera) {
    if (!canvas || !camera || core.loading || !core.contactMode) return null;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    camera.updateMatrixWorld(true);
    let best = null;
    for (const marker of core.contactMarkers?.children ?? []) {
        if (!marker?.visible || marker.userData?.preview || !marker.userData?.contact) continue;
        marker.getWorldPosition(_world);
        const center = projectedCenter(_world, camera, rect);
        if (!Number.isFinite(center.x) || center.z < -1 || center.z > 1) continue;
        const score = Math.hypot(clientX - center.x, clientY - center.y) / (marker.userData.hitRadiusPx ?? 14);
        if (score > 1) continue;
        const depth = camera.position.distanceTo(_world);
        if (!best || score < best.score || (score === best.score && depth < best.depth)) {
            best = { contact: marker.userData.contact, score, depth };
        }
    }
    return best;
}

export function pickSurfaceHitAt(core, clientX, clientY, canvas, camera, { include = null, exclude = null } = {}) {
    if (!canvas || !camera || core.loading) return null;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const includeSet = include ? new Set(include) : null;
    const excludeSet = exclude ? new Set(exclude) : null;
    const pointer = {
        x: 2 * (clientX - rect.left) / rect.width - 1,
        y: 1 - 2 * (clientY - rect.top) / rect.height,
    };
    camera.updateMatrixWorld(true);
    core.scene.updateMatrixWorld(true);
    _raycaster.setFromCamera(pointer, camera);
    const meshes = [];
    for (const body of core.bodies) {
        if (includeSet && !includeSet.has(body)) continue;
        if (excludeSet && excludeSet.has(body)) continue;
        const mesh = body.bodyMesh;
        if (mesh && isShown(mesh)) meshes.push(mesh);
    }
    if (!meshes.length) return null;
    const hit = _raycaster.intersectObjects(meshes, false).find(item => item.face && item.object?.userData?.poseBody);
    if (!hit) return null;
    return {
        body: hit.object.userData.poseBody,
        hit,
        rayOrigin: _raycaster.ray.origin.clone(),
    };
}
