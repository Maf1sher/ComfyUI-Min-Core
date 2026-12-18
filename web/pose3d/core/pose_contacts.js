// Limb-to-surface contact anchors and IK constraints shared by the editor and node preview.
// Contacts bind a limb's contact point (palm / sole) to a skinned triangle on another body.
import * as T from '../vendor/three/three.module.min.js';

export const DEFAULT_CONTACT_OFFSET = 0.012;
const MAX_CONTACTS = 256;

const _v1 = new T.Vector3();
const _v2 = new T.Vector3();
const _v3 = new T.Vector3();
const _normal = new T.Vector3();
const _normalMatrix = new T.Matrix3();

const finite = value => typeof value === 'number' && Number.isFinite(value);
const finiteVec3 = value => Array.isArray(value) && value.length === 3 && value.every(finite);

function idList(bodyIds) {
    if (bodyIds instanceof Set) return bodyIds;
    return new Set(Array.isArray(bodyIds) ? bodyIds : []);
}

function validAnchorData(anchor) {
    if (!anchor || typeof anchor !== 'object') return false;
    if (!Array.isArray(anchor.face) || anchor.face.length !== 3 || !anchor.face.every(index => Number.isInteger(index) && index >= 0)) return false;
    if (!finiteVec3(anchor.barycentric)) return false;
    if (anchor.normal_sign !== 1 && anchor.normal_sign !== -1) return false;
    return finite(anchor.offset) && anchor.offset >= 0 && anchor.offset <= 1;
}

function validContactEntry(contact, knownBodyIds) {
    if (!contact || typeof contact !== 'object') return false;
    if (typeof contact.id !== 'string' || !contact.id || contact.id.length > 80) return false;
    if (contact.type !== 'limb_surface') return false;
    if (!contact.a || typeof contact.a !== 'object') return false;
    if (typeof contact.a.body_id !== 'string' || !knownBodyIds.has(contact.a.body_id)) return false;
    if (typeof contact.a.chain !== 'string' || !contact.a.chain || contact.a.chain.length > 80) return false;
    if (!contact.b || typeof contact.b !== 'object') return false;
    if (typeof contact.b.body_id !== 'string' || !knownBodyIds.has(contact.b.body_id)) return false;
    if (contact.b.body_id === contact.a.body_id) return false;
    return validAnchorData(contact.b);
}

export function validContacts(contacts, bodyIds) {
    if (!Array.isArray(contacts) || contacts.length > MAX_CONTACTS) return false;
    const known = idList(bodyIds);
    const ids = new Set();
    for (const contact of contacts) {
        if (!validContactEntry(contact, known)) return false;
        if (ids.has(contact.id)) return false;
        ids.add(contact.id);
    }
    return true;
}

function cloneContact(contact) {
    return {
        id: contact.id,
        type: contact.type,
        a: { body_id: contact.a.body_id, chain: contact.a.chain },
        b: {
            body_id: contact.b.body_id,
            face: contact.b.face.slice(),
            barycentric: contact.b.barycentric.slice(),
            normal_sign: contact.b.normal_sign,
            offset: contact.b.offset,
        },
    };
}

export function cloneContacts(contacts) {
    if (!Array.isArray(contacts)) return [];
    return contacts.map(cloneContact);
}

export const snapshotContacts = cloneContacts;

export function normalizeStoredContacts(core, contacts) {
    if (!Array.isArray(contacts)) return [];
    const result = [];
    const seen = new Set();
    for (const entry of contacts) {
        if (!validContactEntry(entry, idList(core.bodies.map(body => body.id)))) continue;
        if (seen.has(entry.id)) continue;
        const bodyA = core.bodies.find(body => body.id === entry.a.body_id);
        const bodyB = core.bodies.find(body => body.id === entry.b.body_id);
        if (!bodyA || !bodyB || bodyA === bodyB) continue;
        if (!bodyA.chains?.some(chain => chain.name === entry.a.chain)) continue;
        const vertexCount = bodyB.bodyMesh?.geometry?.attributes?.position?.count;
        if (Number.isInteger(vertexCount) && entry.b.face.some(index => index < 0 || index >= vertexCount)) continue;
        seen.add(entry.id);
        result.push(cloneContact(entry));
        if (result.length >= MAX_CONTACTS) break;
    }
    return result;
}

function facePositions(mesh, face) {
    const geometry = mesh.geometry;
    const vertexCount = geometry?.attributes?.position?.count ?? 0;
    if (!face || face.length !== 3 || face.some(index => !Number.isInteger(index) || index < 0 || index >= vertexCount)) return false;
    mesh.getVertexPosition(face[0], _v1);
    mesh.getVertexPosition(face[1], _v2);
    mesh.getVertexPosition(face[2], _v3);
    return true;
}

export function resolveSurfaceAnchor(body, anchor) {
    const mesh = body?.bodyMesh;
    if (!mesh || !anchor || !validAnchorData(anchor)) return null;
    if (!facePositions(mesh, anchor.face)) return null;
    const w = anchor.barycentric;
    const sum = w[0] + w[1] + w[2];
    if (!(Math.abs(sum) > 1e-8)) return null;
    const u = w[0] / sum, v = w[1] / sum, t = w[2] / sum;
    const point = new T.Vector3()
        .addScaledVector(_v1, u)
        .addScaledVector(_v2, v)
        .addScaledVector(_v3, t);
    const normal = new T.Vector3().subVectors(_v2, _v1).cross(new T.Vector3().subVectors(_v3, _v1));
    if (normal.lengthSq() < 1e-20) return null;
    normal.normalize();
    const normalMatrix = _normalMatrix.getNormalMatrix(mesh.matrixWorld);
    normal.applyMatrix3(normalMatrix).normalize();
    if (anchor.normal_sign < 0) normal.negate();
    point.applyMatrix4(mesh.matrixWorld);
    point.addScaledVector(normal, anchor.offset);
    return { point, normal };
}

function sideTokens(body, chain) {
    const end = body?.bones?.[chain?.ids?.[2]];
    const text = `${end?.name ?? ''} ${chain?.name ?? ''}`.toLowerCase();
    if (/(^|[^a-z])l(_|$)|left/.test(text)) return ['l', 'left'];
    if (/(^|[^a-z])r(_|$)|right/.test(text)) return ['r', 'right'];
    return [];
}

function findBone(body, tokens, suffixes) {
    for (const token of tokens) {
        for (const suffix of suffixes) {
            const name = `${token}_${suffix}`;
            const bone = body.bones?.find(candidate => candidate.name === name);
            if (bone) return bone;
        }
    }
    return null;
}

// Local point on the IK end bone used for the physical contact (palm center or sole/ball area).
export function contactPointLocal(body, chain) {
    const end = body?.bones?.[chain?.ids?.[2]];
    if (!end) return new T.Vector3();
    const tokens = sideTokens(body, chain);
    const chainName = String(chain?.name ?? '').toLowerCase();
    const endName = String(end.name ?? '').toLowerCase();
    const arm = chainName.includes('arm') || endName.includes('wrist');
    const leg = chainName.includes('leg') || endName.includes('foot');
    if (arm) {
        const knuckle = findBone(body, tokens, ['middle1']);
        if (knuckle) {
            knuckle.getWorldPosition(_v1);
            end.worldToLocal(_v1);
            return _v1.clone().multiplyScalar(0.5);
        }
    } else if (leg) {
        const ball = findBone(body, tokens, ['ball']);
        if (ball) {
            ball.getWorldPosition(_v1);
            end.worldToLocal(_v1);
            return _v1.clone().multiplyScalar(0.5);
        }
    }
    return new T.Vector3();
}

export function resolveChainContactPointWorld(body, chain) {
    const end = body?.bones?.[chain?.ids?.[2]];
    if (!end) return null;
    const local = contactPointLocal(body, chain);
    return local.applyMatrix4(end.matrixWorld);
}

function desiredTargetWorld(body, chain, anchorPoint) {
    const end = body?.bones?.[chain?.ids?.[2]];
    if (!end) return null;
    const endWorld = end.getWorldPosition(new T.Vector3());
    const contactWorld = resolveChainContactPointWorld(body, chain);
    if (!contactWorld) return null;
    const delta = contactWorld.sub(endWorld);
    return anchorPoint.clone().sub(delta);
}

export function contactAnchorFromHit(body, hit, { offset = DEFAULT_CONTACT_OFFSET, rayOrigin = null } = {}) {
    const mesh = body?.bodyMesh;
    if (!mesh || !hit?.face) return null;
    body.rootControl.updateMatrixWorld(true);
    const face = [hit.face.a, hit.face.b, hit.face.c];
    if (!facePositions(mesh, face)) return null;
    let barycentric;
    if (hit.barycoord && finite(hit.barycoord.x) && finite(hit.barycoord.y) && finite(hit.barycoord.z)) {
        barycentric = [hit.barycoord.x, hit.barycoord.y, hit.barycoord.z];
    } else if (hit.point) {
        const local = mesh.worldToLocal(hit.point.clone());
        const bary = new T.Vector3();
        if (!T.Triangle.getBarycoord(local, _v1, _v2, _v3, bary)) return null;
        barycentric = [bary.x, bary.y, bary.z];
    } else {
        return null;
    }
    const sum = barycentric[0] + barycentric[1] + barycentric[2];
    if (!(sum > 1e-8)) return null;
    barycentric = barycentric.map(value => value / sum);
    const anchor = {
        body_id: body.id,
        face,
        barycentric,
        normal_sign: 1,
        offset: Number.isFinite(offset) ? Math.max(0, Math.min(1, offset)) : DEFAULT_CONTACT_OFFSET,
    };
    if (rayOrigin) {
        const resolved = resolveSurfaceAnchor(body, anchor);
        if (!resolved) return null;
        const outward = _normal.subVectors(rayOrigin, resolved.point);
        const plain = resolveSurfaceAnchor(body, { ...anchor, offset: 0 });
        if (!plain) return null;
        // The user clicked the visible side of the surface; push the anchor toward the viewer.
        anchor.normal_sign = plain.normal.dot(outward) >= 0 ? 1 : -1;
    }
    return anchor;
}

export function solveContacts(core, { maxPasses = 4 } = {}) {
    const contacts = core?.contacts;
    if (!Array.isArray(contacts) || !contacts.length) return false;
    const updateWorld = () => {
        for (const body of core.bodies) body.rootControl.updateMatrixWorld(true);
    };
    updateWorld();
    const entries = [];
    for (const contact of contacts) {
        contact._invalid = false;
        const bodyA = core.bodies.find(body => body.id === contact.a.body_id);
        const bodyB = core.bodies.find(body => body.id === contact.b.body_id);
        const chain = bodyA?.chains?.find(item => item.name === contact.a.chain);
        if (!bodyA || !bodyB || !chain || !bodyB.bodyMesh) {
            contact._invalid = true;
            contact._reached = false;
            continue;
        }
        entries.push({ contact, bodyA, bodyB, chain, targetWorld: null, invalid: false });
    }
    if (!entries.length) return false;
    const affected = [];
    for (const entry of entries) if (!affected.includes(entry.bodyA)) affected.push(entry.bodyA);
    for (let pass = 0; pass < maxPasses; pass++) {
        updateWorld();
        let changed = false;
        for (const entry of entries) {
            const { contact, bodyA, bodyB, chain } = entry;
            const anchor = resolveSurfaceAnchor(bodyB, contact.b);
            if (!anchor) {
                entry.invalid = true;
                entry.targetWorld = null;
                continue;
            }
            const target = desiredTargetWorld(bodyA, chain, anchor.point);
            if (!target) {
                entry.invalid = true;
                entry.targetWorld = null;
                continue;
            }
            entry.invalid = false;
            entry.targetWorld = target;
            bodyA.handles.updateWorldMatrix(true, false);
            const localTarget = bodyA.handles.worldToLocal(target.clone());
            if (!chain.enabled || chain.target.position.distanceToSquared(localTarget) > 1e-14) changed = true;
            chain.target.position.copy(localTarget);
            chain.enabled = true;
        }
        for (const body of affected) {
            core.withBody(body, () => {
                core.solveIK();
                core.updateMarkers();
            });
        }
        updateWorld();
        if (!changed && pass > 0) break;
    }
    for (const entry of entries) {
        const { contact, bodyA, chain } = entry;
        if (entry.invalid || !entry.targetWorld) {
            contact._invalid = true;
            contact._reached = false;
            continue;
        }
        const root = bodyA.bones[chain.ids[0]].getWorldPosition(new T.Vector3());
        const reach = (chain.lengths?.[0] ?? 0) + (chain.lengths?.[1] ?? 0);
        const distance = root.distanceTo(entry.targetWorld);
        contact._invalid = false;
        contact._reached = distance <= reach + 0.005;
    }
    updateWorld();
    return true;
}
