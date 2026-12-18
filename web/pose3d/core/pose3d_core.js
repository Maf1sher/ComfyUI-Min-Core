// Scene/pose model shared by the node preview and the editor window.
// This module owns no editor DOM; views subscribe to its events.
import * as T from '../vendor/three/three.module.min.js';
import { PoseOpenPose } from '../util/pose_openpose.js';
import { PoseRenderPasses } from '../util/pose_render_passes.js';
import { PoseBodyOutlines } from '../util/pose_body_outline.js';
import { PoseShapeState, validMHRShape, loadMHRShapeBasis } from './shape_state.js';
import { notifyPoseRegions } from '../util/pose_region_bridge.js';
import { buildBonePairs, buildChainPairs, pairedBoneIndex, mirrorChainFor, mirrorBoneRotation, restMirrorForBone, mirrorHandlePair } from './pose_symmetry.js';
import { pickPoseAt } from './pose_picking.js';
import {
    solveContacts,
    validContacts,
    cloneContacts,
    normalizeStoredContacts,
    resolveSurfaceAnchor,
    resolveChainContactPointWorld,
    contactAnchorFromHit,
    evaluateContact,
    defaultContactOffset,
    clampContactOffset,
} from './pose_contacts.js';

const names = ["pelvis", "left_hip", "right_hip", "spine1", "left_knee", "right_knee", "spine2", "left_ankle", "right_ankle", "spine3", "left_foot", "right_foot", "neck", "left_collar", "right_collar", "head", "left_shoulder", "right_shoulder", "left_elbow", "right_elbow", "left_wrist", "right_wrist"];
const parents = [-1, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 9, 9, 12, 13, 14, 16, 17, 18, 19];
const v = (x, y, z) => new T.Vector3(x, y, z);
const fingerNames = ["index", "middle", "pinky", "ring", "thumb"];
const embeddedBodies = new Map();
const DEFAULT_BODY_COLOR = '#d6a85f';
export const DEFAULT_FOV = 36;
export const MIN_FOV = 10;
export const MAX_FOV = 120;
const finiteVector = (value, size) => Array.isArray(value) && value.length === size && value.every(Number.isFinite);
export const validFov = value => Number.isFinite(value) && value >= MIN_FOV && value <= MAX_FOV;
export const validBodyColor = color => typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color);
const validScale = value => finiteVector(value, 3) && value.every(s => s > 1e-6 && s <= 1000);
export const validCameraView = view => finiteVector(view?.position, 3) && finiteVector(view?.target, 3) && validFov(view?.fov) && view.position.some((value, index) => value !== view.target[index]);
export const copyCameraView = view => ({ position: view.position.slice(), target: view.target.slice(), fov: view.fov });
const BODY_FIELDS = ['gender', 'source', 'bodyMesh', 'rootControl', 'bodyRoot', 'bones', 'pelvisBone', 'proceduralRotations', 'proceduralInputs', 'material', 'proxyParts', 'rootMarker', 'markers', 'handles', 'poleLinks', 'chains', 'openPose', 'shape', 'bonePairs', 'chainPairs', 'chainMirrorFrames', 'controlMarkers'];
const CONTROL_GROUPS = ['fingers', 'toes', 'jaw'];
const CONTROL_SELECTED_COLOR = new T.Color(0xffd166);
const CONTROL_HOVER_COLOR = new T.Color(0x8be9fd);
const CONTROL_PARTNER_COLOR = new T.Color(0xff9f43);
const _handleWorld = new T.Vector3();
const BODY_COLORS = ["#d6a85f", "#6fa8d6", "#d68fa8", "#8fd6a8", "#d6c68f", "#a88fd6", "#8fd6d6", "#d68f8f"];
const EMPTY_SCENE_JSON = '{"version":1,"selected_body_id":null,"floor_visible":true,"outline_enabled":false,"camera":{"position":[0,1.2,5.2],"target":[0,0.95,0],"fov":36},"lighting":{"direction":[-2,3,2]},"bodies":[],"openpose":{"version":2,"width":768,"height":1024,"people":[]}}';

async function loadDefaultBody(gender) {
    const key = `mhr_${gender}`;
    if (!embeddedBodies.has(key)) embeddedBodies.set(key, (async () => {
        const response = await fetch(new URL(`../vendor/pose3d/mhr_${gender}.json.gz`, import.meta.url));
        if (!response.ok) throw Error(`Default body asset: HTTP ${response.status}`);
        const stream = new Blob([await response.arrayBuffer()]).stream().pipeThrough(new DecompressionStream('gzip'));
        return JSON.parse(await new Response(stream).text());
    })());
    try {
        return await embeddedBodies.get(key);
    } catch (error) {
        embeddedBodies.delete(key);
        throw error;
    }
}

export function solveTwoBone(root, target, pole, a, b, fallbackBend = null, fallbackAxis = null) {
    const axis = target.clone().sub(root), distance = axis.length();
    if (distance < 1e-8) axis.copy(fallbackAxis ?? v(0, -1, 0)).normalize();
    else axis.divideScalar(distance);
    // Exact extension must not introduce an artificial elbow/knee bend on snap.
    const d = T.MathUtils.clamp(distance, Math.max(Math.abs(a - b), 1e-8), a + b);
    const bend = pole.clone().sub(root).addScaledVector(axis, -pole.clone().sub(root).dot(axis));
    if (bend.lengthSq() < 1e-12 && fallbackBend) bend.copy(fallbackBend).addScaledVector(axis, -fallbackBend.dot(axis));
    if (bend.lengthSq() < 1e-8) {
        bend.set(0, 0, 1).addScaledVector(axis, -axis.z);
        if (bend.lengthSq() < 1e-8) bend.set(1, 0, 0);
    }
    bend.normalize();
    const along = (a * a - b * b + d * d) / (2 * d), height = Math.sqrt(Math.max(0, a * a - along * along));
    return { joint: root.clone().addScaledVector(axis, along).addScaledVector(bend, height), end: root.clone().addScaledVector(axis, d) };
}

function defaultRig(body) {
    const wide = body === "male" ? 1.12 : 1;
    const points = [[0, .92, 0], [-.105, .9, 0], [.105, .9, 0], [0, 1.08, 0], [-.105, .5, .015], [.105, .5, .015], [0, 1.24, 0], [-.105, .1, 0], [.105, .1, 0], [0, 1.42, 0], [-.105, .055, .15], [.105, .055, .15], [0, 1.56, 0], [-.09 * wide, 1.43, 0], [.09 * wide, 1.43, 0], [0, 1.7, 0], [-.2 * wide, 1.43, 0], [.2 * wide, 1.43, 0], [-.49 * wide, 1.41, 0], [.49 * wide, 1.41, 0], [-.75 * wide, 1.4, 0], [.75 * wide, 1.4, 0]];
    const ns = [...names], ps = [...parents];
    for (const side of ["left", "right"]) {
        const s = side === "left" ? -1 : 1, wrist = side === "left" ? 20 : 21;
        for (let f = 0; f < 5; f++) {
            let parent = wrist;
            for (let k = 0; k < 3; k++) {
                const len = f === 4 ? .055 : .075;
                const p = [s * (.75 * wide + .035 + len * (k + 1)), 1.4 + (f === 4 ? -.035 : 0), .035 * (f - 2)];
                ns.push(`${side}_${fingerNames[f]}${k + 1}`);
                ps.push(parent);
                parent = points.length;
                points.push(p);
            }
        }
    }
    return { joints: points, parents: ps, names: ns };
}

export class Pose3DCore {
    constructor(node) {
        this.node = node;
        this.widget = name => node.widgets?.find(widget => widget.name === name);
        this._listeners = new Map();
        this.gender = 'female';
        this.disposed = false;
        this.loading = true;
        this.importing = false;
        this.samImportJob = null;
        this.bodies = [];
        this.nextBodyId = 0;
        this.bodyAssets = new Map();
        this.history = [];
        this.future = [];
        this.status = '';
        this.ready = Promise.resolve();
        this.loadId = 0;
        this.regionRevision = 0;
        this.cameraDirty = false;
        this.bodyContext = null;
        this.selectedBody = null;
        this.activeBody = null;
        this.selected = null;
        this.hovered = null;
        this.controlVisibility = { fingers: true, toes: true, jaw: true };
        this.contacts = [];
        this.selectedContact = null;
        this.hoveredContact = null;
        this.contactMode = false;
        this.contactPreview = null;
        this.nextContactId = 0;
        this.ray = new T.Raycaster();
        this.editorHelpers = new Set();
        this.captureRenderer = null;

        this.scene = new T.Scene();
        this.scene.background = new T.Color('#000000');
        this.sceneBodies = new T.Group();
        this.scene.add(this.sceneBodies);
        this.contactOverlay = new T.Group();
        this.contactOverlay.name = 'Contact markers';
        this.contactOverlay.visible = false;
        this.contactMarkers = new T.Group();
        this.contactLinks = new T.Group();
        this.contactOverlay.add(this.contactLinks, this.contactMarkers);
        this.contactMarkerMap = new Map();
        this.contactPreviewMarker = new T.Mesh(
            new T.SphereGeometry(.022, 14, 10),
            new T.MeshBasicMaterial({ color: 0x57e0af, depthTest: false, depthWrite: false, transparent: true, opacity: .7 }),
        );
        this.contactPreviewMarker.renderOrder = 7;
        this.contactPreviewMarker.visible = false;
        this.contactPreviewMarker.userData = { preview: true, baseRadius: .022, pixelRadius: 9 };
        const previewGeometry = new T.BufferGeometry();
        previewGeometry.setAttribute('position', new T.BufferAttribute(new Float32Array(6), 3));
        this.contactPreviewLine = new T.Line(previewGeometry, new T.LineBasicMaterial({ color: 0x57e0af, transparent: true, opacity: .45, depthTest: false, depthWrite: false }));
        this.contactPreviewLine.renderOrder = 5;
        this.contactPreviewLine.frustumCulled = false;
        this.contactPreviewLine.visible = false;
        this.contactMarkers.add(this.contactPreviewMarker);
        this.contactLinks.add(this.contactPreviewLine);
        this.scene.add(this.contactOverlay);
        this.editorHelpers.add(this.contactOverlay);
        this.camera = new T.PerspectiveCamera(DEFAULT_FOV, 1, .01, 100);
        this.camera.position.set(0, 1.2, 5.2);
        this.cameraTarget = new T.Vector3(0, .95, 0);

        this.scene.add(new T.HemisphereLight(0xc9dcff, 0x253044, 1.7));
        const key = this.keyLight = new T.DirectionalLight(0xffffff, 3.2);
        key.position.set(-2, 4, 3);
        key.target.position.set(0, .95, 0);
        key.castShadow = true;
        key.shadow.mapSize.set(2048, 2048);
        key.shadow.camera.left = -2;
        key.shadow.camera.right = 2;
        key.shadow.camera.top = 3;
        key.shadow.camera.bottom = -2;
        key.shadow.bias = -.0001;
        this.scene.add(key, key.target);
        const rim = new T.DirectionalLight(0x87aaff, 2);
        rim.position.set(2, 2, -3);
        this.scene.add(rim);
        this.grid = new T.GridHelper(4, 20, 0xffffff, 0xffffff);
        this.grid.position.y = .001;
        this.scene.add(this.grid);
        this.floorVisible = true;
        this.outlineEnabled = false;
        this.renderPasses = new PoseRenderPasses();
        this.bodyOutlines = new PoseBodyOutlines();
        this.syncCameraAspect();
    }

    on(event, handler) {
        let set = this._listeners.get(event);
        if (!set) {
            set = new Set();
            this._listeners.set(event, set);
        }
        set.add(handler);
        return () => this.off(event, handler);
    }

    off(event, handler) {
        this._listeners.get(event)?.delete(handler);
    }

    emit(event, payload) {
        const set = this._listeners.get(event);
        if (!set) return;
        for (const handler of [...set]) {
            try {
                handler(payload);
            } catch (error) {
                console.error(`[Min-Core] Pose3D core event "${event}" failed.`, error);
            }
        }
    }

    setStatus(text) {
        if (this.status === text) return;
        this.status = text;
        this.emit('status', text);
    }

    setLoading(value) {
        const next = !!value;
        if (this.loading === next) return;
        this.loading = next;
        this.emit('loading');
        this.emit('ui');
    }

    markCameraDirty() {
        this.cameraDirty = true;
    }

    flushCameraCommit() {
        if (!this.cameraDirty || this.loading || this.disposed) return;
        this.commit();
    }

    outputAspect() {
        const width = Number(this.widget('width')?.value) || 768;
        const height = Number(this.widget('height')?.value) || 1024;
        return width / height;
    }

    setCameraAspect(aspect) {
        if (!Number.isFinite(aspect) || aspect <= 0) return;
        if (this.camera.aspect !== aspect) {
            this.camera.aspect = aspect;
            this.camera.updateProjectionMatrix();
        }
    }

    syncCameraAspect() {
        this.setCameraAspect(this.outputAspect());
    }

    withCameraAspect(aspect, action) {
        const previous = this.camera.aspect;
        this.setCameraAspect(aspect);
        try {
            return action();
        } finally {
            this.setCameraAspect(previous);
        }
    }

    withBody(body, action) {
        const previous = Object.fromEntries(BODY_FIELDS.map(key => [key, this[key]])), context = this.bodyContext;
        this.useBody(body);
        try {
            return action();
        } finally {
            Object.assign(this, previous);
            this.bodyContext = context;
        }
    }

    useBody(body) {
        for (const key of BODY_FIELDS) this[key] = body?.[key];
        this.bodyContext = body;
    }

    async prepareBody(saved = {}) {
        const gender = ['female', 'male'].includes(saved.body) ? saved.body : 'female';
        const data = await loadDefaultBody(gender);
        let basis, error;
        if (data.kind === 'MHR') {
            try {
                basis = await loadMHRShapeBasis();
            } catch (cause) {
                error = cause.message;
            }
        }
        const key = `${data.kind}:${gender}`, prepared = { gender, data, basis, error, validation: this.bodyAssets.get(key)?.validation };
        this.bodyAssets.set(key, prepared);
        return prepared;
    }

    createBody(prepared, saved = {}, id) {
        this.gender = prepared.gender;
        this.build(prepared.data);
        if (!id) id = `body-${++this.nextBodyId}`;
        else this.nextBodyId = Math.max(this.nextBodyId, Number(id.match(/^body-(\d+)$/)?.[1]) || 0);
        const body = { id, prepared, ...Object.fromEntries(BODY_FIELDS.map(key => [key, this[key]])) };
        body.mirrorX = saved.mirror_x === true;
        const shape = new PoseShapeState(() => {
            this.resolveContacts();
            this.commit();
        }, () => this.record());
        body.shape = shape;
        this.shape = shape;
        this.bodyContext = body;
        shape.bind(body.bodyMesh, prepared.data, prepared.basis, prepared.error);
        this.bodies.push(body);
        for (const object of [body.rootControl, ...body.bones, ...body.handles.children, ...(body.bodyMesh ? [body.bodyMesh] : [])]) {
            object.userData.poseBody = body;
        }
        prepared.validation = {
            gender: body.gender,
            source: body.source,
            bones: body.bones.map(bone => ({ name: bone.name })),
            chains: body.chains.map(chain => ({ name: chain.name })),
            proceduralCount: body.proceduralRotations.length,
        };
        this.setBodyColor(validBodyColor(saved.body_color) ? saved.body_color : DEFAULT_BODY_COLOR);
        if (validMHRShape(saved.shape)) shape.restore(saved.shape);
        if (this.validBodyState(saved, body)) this.restoreBody(body, saved);
        else if (finiteVector(saved.root_transform?.position, 3) && finiteVector(saved.root_transform?.quaternion, 4) && saved.root_transform.quaternion.some(value => value !== 0)) {
            body.rootControl.position.fromArray(saved.root_transform.position);
            body.rootControl.quaternion.fromArray(saved.root_transform.quaternion).normalize();
            if (validScale(saved.root_transform.scale)) body.rootControl.scale.fromArray(saved.root_transform.scale);
        }
        this.updateMarkers();
        return body;
    }

    destroyBody(body) {
        this.bodyOutlines.remove(body);
        const geometries = new Set(), materials = new Set();
        for (const root of [body.rootControl, body.markers, body.poleLinks]) {
            root.removeFromParent();
            root.traverse(object => {
                if (object.geometry) geometries.add(object.geometry);
                for (const material of Array.isArray(object.material) ? object.material : [object.material]) {
                    if (material) materials.add(material);
                }
                object.skeleton?.dispose();
            });
        }
        geometries.forEach(item => item.dispose());
        materials.forEach(item => item.dispose());
        this.bodies = this.bodies.filter(item => item !== body);
    }

    clearBodies() {
        for (const body of [...this.bodies]) this.destroyBody(body);
        this.contacts = [];
        this.selectedContact = null;
        this.hoveredContact = null;
        this.contactPreview = null;
        this.updateContactMarkers();
        this.activeBody = null;
        this.selectedBody = null;
        this.selected = null;
        this.useBody(null);
    }

    build(data) {
        this.bodyMesh = null;
        this.controlMarkers = new Map();
        this.markers = new T.Group();
        this.handles = new T.Group();
        this.poleLinks = new T.Group();
        this.scene.add(this.markers, this.poleLinks);
        const rig = data.available ? data : defaultRig(this.gender);
        this.source = data.available ? data.kind : "procedural";
        const ns = rig.names || [...names, ...(rig.joints.length === 24 ? ["left_hand", "right_hand"] : [...['left', 'right'].flatMap(side => fingerNames.flatMap(f => [1, 2, 3].map(k => `${side}_${f}${k}`)))])];
        // Keep skin indices and legacy joint arrays intact. This extra parent bone
        // transforms the entire rig, mesh and IK handles about the feet together.
        this.rootControl = new T.Bone();
        this.rootControl.name = 'Root controller';
        this.rootControl.userData.rootController = true;
        this.sceneBodies.add(this.rootControl);
        this.rootControl.add(this.handles);
        this.bodyRoot = new T.Group();
        if (data.available) this.bodyRoot.position.y = -(data.groundY ?? Math.min(...data.vertices.filter((_, i) => i % 3 === 1)));
        this.rootControl.add(this.bodyRoot);
        this.bones = rig.joints.map((_, i) => {
            const bone = new T.Bone();
            bone.name = ns[i];
            bone.userData.index = i;
            return bone;
        });
        rig.joints.forEach((p, i) => {
            const parent = rig.parents[i], bone = this.bones[i], local = rig.localTransforms?.[i];
            if (local) {
                bone.position.fromArray(local.position);
                bone.quaternion.fromArray(local.quaternion).normalize();
                bone.scale.setScalar(local.scale ?? 1);
            } else {
                bone.position.fromArray(p);
                if (parent >= 0) bone.position.sub(v(...rig.joints[parent]));
            }
            if (parent >= 0) this.bones[parent].add(bone);
            else this.bodyRoot.add(bone);
        });
        this.pelvisBone = this.bones[data.pelvisIndex ?? ns.findIndex(name => name.toLowerCase() === 'pelvis')];
        this.proceduralRotations = (data.proceduralRotations ?? []).map(rule => ({ ...rule, bind: this.bones[rule.bone].quaternion.clone() }));
        this.proceduralInputs = new Map();
        for (const rule of this.proceduralRotations) {
            for (const axis of rule.axes) {
                for (const [index] of axis) {
                    if (!this.proceduralInputs.has(index)) {
                        this.proceduralInputs.set(index, { inverseBind: this.bones[index].quaternion.clone().invert(), angles: new T.Euler() });
                    }
                }
            }
        }
        this.material = new T.MeshPhysicalMaterial({
            side: data.kind === 'MHR' ? T.DoubleSide : T.FrontSide,
            color: DEFAULT_BODY_COLOR,
            roughness: .38,
            metalness: .04,
            clearcoat: .2,
            clearcoatRoughness: .38,
        });
        this.proxyParts = [];
        this.rootMarker = new T.Mesh(new T.RingGeometry(.27, .30, 64), new T.MeshBasicMaterial({ color: this.material.color.clone(), side: T.DoubleSide, depthTest: false, depthWrite: false, transparent: true }));
        this.rootMarker.name = 'Root controller circle';
        this.rootMarker.rotation.x = -Math.PI / 2;
        this.rootMarker.position.y = .006;
        this.rootMarker.renderOrder = 2;
        this.rootMarker.userData.object = this.rootControl;
        this.rootMarker.userData.hitRadiusPx = 13;
        this.rootControl.add(this.rootMarker);
        if (data.available) {
            const geo = new T.BufferGeometry();
            geo.setAttribute('position', new T.Float32BufferAttribute(data.vertices, 3));
            geo.setIndex(data.faces);
            geo.setAttribute('skinIndex', new T.Uint16BufferAttribute(data.indices, 4));
            geo.setAttribute('skinWeight', new T.Float32BufferAttribute(data.weights, 4));
            geo.computeVertexNormals();
            const mesh = new T.SkinnedMesh(geo, this.material);
            this.bodyRoot.add(mesh);
            this.bodyRoot.updateMatrixWorld(true);
            mesh.bind(new T.Skeleton(this.bones));
            mesh.normalizeSkinWeights();
            mesh.frustumCulled = false;
            mesh.castShadow = true;
            mesh.receiveShadow = true;
            this.bodyMesh = mesh;
        } else {
            for (let i = 1; i < this.bones.length; i++) {
                const parent = this.bones[i].parent;
                const radius = i >= 22 ? .013 : ([4, 5].includes(i) ? .065 : [18, 19, 20, 21].includes(i) ? .042 : [3, 6, 9, 12].includes(i) ? .105 : .055);
                const mesh = new T.Mesh(new T.CapsuleGeometry(radius, 1, 6, 12), this.material);
                parent.add(mesh);
                mesh.castShadow = true;
                mesh.receiveShadow = true;
                this.proxyParts.push({ mesh, child: this.bones[i], radius });
            }
            const ellipsoid = (index, scale, offset) => {
                const mesh = new T.Mesh(new T.SphereGeometry(1, 32, 24), this.material);
                mesh.scale.fromArray(scale);
                mesh.position.fromArray(offset);
                mesh.castShadow = true;
                mesh.receiveShadow = true;
                this.bones[index].add(mesh);
            };
            ellipsoid(0, [this.gender === 'female' ? .17 : .16, .14, .12], [0, 0, 0]);
            ellipsoid(6, [this.gender === 'male' ? .22 : .19, .22, .12], [0, .025, 0]);
            ellipsoid(15, [.085, .115, .09], [0, .045, .005]);
            for (const i of [10, 11]) ellipsoid(i, [.052, .04, .105], [0, 0, .01]);
        }
        const controls = data.controlJoints ? new Set(data.controlJoints) : null;
        this.bonePairs = buildBonePairs(this.bones);
        this.bones.forEach(bone => {
            bone.userData.restLocalQuaternion = bone.quaternion.clone();
        });
        const restResolved = new Set();
        const resolveRest = bone => {
            if (restResolved.has(bone)) return;
            const parent = bone.parent?.isBone ? bone.parent : null;
            if (parent) resolveRest(parent);
            const parentRest = parent?.userData.restWorldQuaternion ?? new T.Quaternion();
            bone.userData.restParentWorldQuaternion = parentRest.clone();
            bone.userData.restWorldQuaternion = parentRest.clone().multiply(bone.userData.restLocalQuaternion);
            restResolved.add(bone);
        };
        this.bones.forEach(resolveRest);
        const restPositionsResolved = new Set();
        const resolveRestPosition = bone => {
            if (restPositionsResolved.has(bone)) return;
            const parent = bone.parent?.isBone ? bone.parent : null;
            let parentPosition, parentRotation;
            if (parent) {
                resolveRestPosition(parent);
                parentPosition = parent.userData.restRootPosition;
                parentRotation = parent.userData.restWorldQuaternion;
            } else {
                parentPosition = this.bodyRoot.position;
                parentRotation = new T.Quaternion();
            }
            const offset = bone.position.clone().applyQuaternion(parentRotation);
            bone.userData.restRootPosition = parentPosition.clone().add(offset);
            bone.userData.restMirrorLocalFrame = restMirrorForBone(bone);
            restPositionsResolved.add(bone);
        };
        this.bones.forEach(resolveRestPosition);
        this.bones.forEach((bone, i) => {
            if (controls && !controls.has(i)) return;
            const pelvis = bone === this.pelvisBone, color = pelvis ? 0x57e0af : 0xffffff;
            const finger = controls ? fingerNames.some(name => bone.name.includes(name)) : i >= 22;
            const radius = pelvis ? .025 : (finger ? .007 : .0125);
            const sphere = new T.Mesh(
                new T.SphereGeometry(radius, 10, 8),
                new T.MeshBasicMaterial({ color, depthTest: false, transparent: true }),
            );
            sphere.renderOrder = 3;
            sphere.userData.object = bone;
            sphere.userData.baseColor = new T.Color(color);
            sphere.userData.baseRadius = radius;
            sphere.userData.pixelRadius = pelvis ? 6.5 : (finger ? 4.5 : 5.5);
            sphere.userData.hitRadiusPx = finger ? 11 : 14;
            sphere.userData.controlGroup = finger ? 'fingers'
                : /(^|_)(ball|toe|toes)(_|\d|$)/i.test(bone.name) ? 'toes'
                    : /(^|_)jaw($|_)/i.test(bone.name) ? 'jaw' : 'body';
            this.markers.add(sphere);
            this.controlMarkers.set(i, sphere);
        });
        this.bodyRoot.updateMatrixWorld(true);
        this.chains = [];
        // Neutral bodies face +Z: elbow poles go behind (-Z), knee poles in front (+Z).
        const chains = data.ikChains
            ? data.ikChains.map(c => [c.name, c.bones.map(b => ns.indexOf(b)), c.poleOffset])
            : [['Left arm', [16, 18, 20], [0, 0, -.35]], ['Right arm', [17, 19, 21], [0, 0, -.35]], ['Left leg', [1, 4, 7], [0, 0, .5]], ['Right leg', [2, 5, 8], [0, 0, .5]]];
        for (const [name, ids, poleOffset] of chains) {
            const end = this.bones[ids[2]].getWorldPosition(v(0, 0, 0));
            const joint = this.bones[ids[1]].getWorldPosition(v(0, 0, 0));
            const start = this.bones[ids[0]].getWorldPosition(v(0, 0, 0));
            const chain = { name, ids, lengths: [start.distanceTo(joint), joint.distanceTo(end)], enabled: true, lastTarget: end.clone() };
            for (const [kind, position, color] of [['target', end, 0x57e0af], ['pole', joint.clone().add(v(...poleOffset)), 0xd78aff]]) {
                const handle = new T.Mesh(
                    new T.SphereGeometry(.035, 14, 10),
                    new T.MeshBasicMaterial({ color, depthTest: false, transparent: true }),
                );
                handle.position.copy(position);
                handle.renderOrder = 4;
                handle.userData = {
                    chain, kind,
                    baseColor: new T.Color(color),
                    baseRadius: .035,
                    pixelRadius: 8,
                    hitRadiusPx: 19,
                };
                handle.name = `${name} ${kind}`;
                this.handles.add(handle);
                chain[kind] = handle;
            }
            const geometry = new T.BufferGeometry();
            geometry.setAttribute('position', new T.BufferAttribute(new Float32Array(6), 3));
            chain.poleLink = new T.Line(geometry, new T.LineBasicMaterial({ color: 0xd78aff, linewidth: 1, transparent: true, opacity: .7, depthTest: false, depthWrite: false }));
            chain.poleLink.name = `${name} pole connection`;
            chain.poleLink.renderOrder = 2;
            chain.poleLink.frustumCulled = false;
            this.poleLinks.add(chain.poleLink);
            chain.poleDistance = v(...poleOffset).length();
            this.chains.push(chain);
            this.rememberChainPose(chain);
            this.syncFKChain(chain, true);
        }
        this.chainPairs = buildChainPairs(this.chains, ns);
        this.chainMirrorFrames = new Map();
        for (const [chain, partner] of this.chainPairs) {
            const ancestors = new Set();
            for (let bone = this.bones[chain.ids[0]]; bone; bone = bone.parent) {
                if (bone.isBone) ancestors.add(bone);
            }
            let frame = this.rootControl;
            for (let bone = this.bones[partner.ids[0]]; bone; bone = bone.parent) {
                if (bone.isBone && ancestors.has(bone)) {
                    frame = bone;
                    break;
                }
            }
            this.chainMirrorFrames.set(chain, frame);
        }
        this.openPose = new PoseOpenPose(this.bones, this.bodyMesh, this.source, data.openpose);
        this.updateMarkers();
    }

    updateControllerVisibility() {
        // Show pose controls only for the selected body. Nearby or overlapping
        // bodies would otherwise stack several sets of markers and IK handles
        // in the same area. Selecting another body (tree, mesh click or undo)
        // switches the visible control set to that body. Contact mode also
        // exposes IK targets and root rings for the other bodies so contacts
        // can be created and adjusted directly.
        for (const body of this.bodies) {
            const visible = body === this.selectedBody;
            for (const marker of body.markers?.children ?? []) {
                marker.visible = this.controlVisibility[marker.userData.controlGroup] !== false;
            }
            body.markers.visible = visible;
            body.poleLinks.visible = visible;
            body.handles.visible = visible || this.contactMode;
            body.rootMarker.visible = visible || this.contactMode;
            for (const handle of body.handles?.children ?? []) {
                handle.visible = visible || (this.contactMode && handle.userData.kind === 'target');
            }
        }
        if (this.contactOverlay) this.contactOverlay.visible = this.contactMode === true;
        this.refreshControlAppearance();
    }

    isControlHidden(object) {
        if (!object?.isBone || object.userData.rootController) return false;
        const body = object.userData.poseBody;
        const marker = body?.controlMarkers?.get(object.userData.index);
        return !!marker && !marker.visible;
    }

    applyControlVisibility(state) {
        if (!state || typeof state !== 'object') return;
        for (const group of CONTROL_GROUPS) {
            if (typeof state[group] === 'boolean') this.controlVisibility[group] = state[group];
        }
        for (const body of this.bodies) {
            for (const marker of body.markers?.children ?? []) {
                marker.visible = this.controlVisibility[marker.userData.controlGroup] !== false;
            }
        }
    }

    setControlGroupVisible(group, visible) {
        if (this.loading || this.disposed || !CONTROL_GROUPS.includes(group)) return false;
        const next = visible === true;
        if (this.controlVisibility[group] === next) return false;
        this.controlVisibility[group] = next;
        for (const body of this.bodies) {
            for (const marker of body.markers?.children ?? []) {
                if (marker.userData.controlGroup === group) marker.visible = next;
            }
        }
        if (this.hovered && this.isControlHidden(this.hovered)) this.setHoverObject(null);
        let cleared = false;
        if (this.selected && this.isControlHidden(this.selected)) {
            this.selected = null;
            cleared = true;
        }
        this.refreshControlAppearance();
        this.commit();
        this.emit('settings');
        if (cleared) this.emit('selection');
        else this.emit('render');
        return true;
    }

    activateBody(body) {
        if (!body || !this.bodies.includes(body)) return;
        this.activeBody = body;
        this.selectedBody = body;
        this.useBody(body);
        this.updateControllerVisibility();
        this.setStatus(`${body.source} · articulated hands`);
        this.emit('selection');
        this.emit('ui');
    }

    selectScene() {
        this.selectedBody = null;
        this.selected = null;
        this.hovered = null;
        const hadContact = this.selectedContact !== null;
        this.selectedContact = null;
        this.hoveredContact = null;
        this.updateControllerVisibility();
        this.refreshControlAppearance();
        this.emit('selection');
        if (hadContact) this.emit('contacts');
        this.emit('ui');
        this.commit();
    }

    selectObject(object) {
        if (!object || this.isControlHidden(object)) return;
        if (object.userData.poseBody && object.userData.poseBody !== this.selectedBody) this.activateBody(object.userData.poseBody);
        const chain = object.userData.chain;
        let markersDirty = false;
        if (chain && !chain.enabled) {
            this.updateProceduralRotations();
            this.rootControl.updateMatrixWorld(true);
            this.syncFKChain(chain, true);
            markersDirty = true;
        }
        if (object === this.pelvisBone) {
            this.preparePelvisIK();
            markersDirty = true;
        }
        if (markersDirty) this.updateMarkers();
        this.selected = object;
        const hadContact = this.selectedContact !== null;
        this.selectedContact = null;
        this.hoveredContact = null;
        this.refreshControlAppearance();
        this.emit('selection');
        if (hadContact) this.emit('contacts');
    }

    findBody(id) {
        return this.bodies.find(body => body.id === id) ?? null;
    }

    findChain(body, name) {
        return body?.chains?.find(chain => chain.name === name) ?? null;
    }

    contactForChain(body, chain) {
        if (!body || !chain) return null;
        return this.contacts.find(contact => contact.a.body_id === body.id && contact.a.chain === chain.name) ?? null;
    }

    isChainAnchored(body, chain) {
        const contact = this.contactForChain(body, chain);
        return !!contact && contact.enabled !== false && !contact._paused;
    }

    setHoveredContact(contact) {
        const next = contact && this.contacts.includes(contact) ? contact : null;
        if (this.hoveredContact === next) return;
        this.hoveredContact = next;
        this.refreshControlAppearance();
        this.emit('render');
    }

    selectContact(contact) {
        if (!contact || !this.contacts.includes(contact)) return false;
        this.selectedContact = contact;
        this.hoveredContact = null;
        this.selected = null;
        this.refreshControlAppearance();
        this.emit('selection');
        this.emit('contacts');
        return true;
    }

    setContactMode(enabled) {
        if (this.loading || this.disposed) return false;
        const next = enabled === true;
        if (this.contactMode === next) return false;
        this.contactMode = next;
        if (!next) {
            this.selectedContact = null;
            this.hoveredContact = null;
            this.contactPreview = null;
            if (this.contactPreviewMarker) this.contactPreviewMarker.visible = false;
            if (this.contactPreviewLine) this.contactPreviewLine.visible = false;
        }
        this.updateControllerVisibility();
        this.refreshControlAppearance();
        this.commit();
        this.emit('settings');
        this.emit('contacts');
        this.emit('selection');
        this.emit('render');
        return true;
    }

    nextContactIdString() {
        let id;
        do {
            this.nextContactId = (this.nextContactId ?? 0) + 1;
            id = `contact-${this.nextContactId}`;
        } while (this.contacts.some(contact => contact.id === id));
        return id;
    }

    addContactFromHit(body, chain, anchorBody, hit, options = {}) {
        if (!this.bodies.includes(body) || !this.bodies.includes(anchorBody) || body === anchorBody) return null;
        const chainObj = typeof chain === 'string' ? this.findChain(body, chain) : chain;
        if (!chainObj || this.findChain(body, chainObj.name) !== chainObj) return null;
        if (!anchorBody.bodyMesh || !hit?.face) return null;
        if (this.contactForChain(body, chainObj)) return null;
        if (this.contacts.length >= 256) {
            this.setStatus('The scene supports up to 256 contacts.');
            return null;
        }
        const anchor = contactAnchorFromHit(anchorBody, hit, {
            offset: Number.isFinite(options.offset) ? options.offset : defaultContactOffset(chainObj),
            rayOrigin: options.rayOrigin ?? null,
        });
        if (!anchor) return null;
        const localOffset = Array.isArray(options.localOffset) && options.localOffset.length === 3 && options.localOffset.every(Number.isFinite)
            ? options.localOffset.slice()
            : [0, 0, 0];
        const contact = {
            id: this.nextContactIdString(),
            type: 'limb_surface',
            enabled: true,
            a: { body_id: body.id, chain: chainObj.name, local_offset: localOffset },
            b: anchor,
        };
        contact._reached = true;
        contact._paused = false;
        this.contacts.push(contact);
        this.contactPreview = null;
        this.selectedContact = contact;
        this.hoveredContact = null;
        this.selected = null;
        this.resolveContacts();
        this.updateContactMarkers();
        this.refreshControlAppearance();
        this.emit('contacts');
        this.emit('selection');
        this.emit('render');
        return contact;
    }

    previewContactFromHit(body, chain, anchorBody, hit, options = {}) {
        if (!this.bodies.includes(body) || !this.bodies.includes(anchorBody) || body === anchorBody) {
            this.clearContactPreview();
            return null;
        }
        const chainObj = typeof chain === 'string' ? this.findChain(body, chain) : chain;
        if (!chainObj || this.findChain(body, chainObj.name) !== chainObj || this.contactForChain(body, chainObj)) {
            this.clearContactPreview();
            return null;
        }
        if (!anchorBody.bodyMesh || !hit?.face) {
            this.clearContactPreview();
            return null;
        }
        const anchor = contactAnchorFromHit(anchorBody, hit, {
            offset: Number.isFinite(options.offset) ? options.offset : defaultContactOffset(chainObj),
            rayOrigin: options.rayOrigin ?? null,
        });
        if (!anchor) {
            this.clearContactPreview();
            return null;
        }
        const localOffset = Array.isArray(options.localOffset) && options.localOffset.length === 3 && options.localOffset.every(Number.isFinite)
            ? options.localOffset.slice()
            : [0, 0, 0];
        const candidate = {
            id: 'preview',
            type: 'limb_surface',
            enabled: true,
            a: { body_id: body.id, chain: chainObj.name, local_offset: localOffset },
            b: anchor,
        };
        const evaluation = evaluateContact(this, candidate);
        if (!evaluation.valid) {
            this.clearContactPreview();
            return null;
        }
        candidate._reached = evaluation.reached;
        candidate._invalid = false;
        this.contactPreview = {
            contact: candidate,
            reached: evaluation.reached,
            valid: true,
            distance: evaluation.distance,
            reach: evaluation.reach,
        };
        this.updateContactMarkers();
        this.emit('render');
        return this.contactPreview;
    }

    clearContactPreview() {
        if (!this.contactPreview) return false;
        this.contactPreview = null;
        this.updateContactPreviewMarker();
        this.emit('render');
        return true;
    }

    anchorContactFromHit(contact, anchorBody, hit, options = {}) {
        if (!contact || !this.contacts.includes(contact) || !this.bodies.includes(anchorBody)) return false;
        if (anchorBody.id !== contact.b?.body_id) return false;
        const anchor = contactAnchorFromHit(anchorBody, hit, {
            offset: contact.b?.offset ?? defaultContactOffset(this.findChain(this.findBody(contact.a?.body_id), contact.a?.chain)),
            rayOrigin: options.rayOrigin ?? null,
        });
        if (!anchor) return false;
        contact.b = anchor;
        this.resolveContacts();
        this.updateContactMarkers();
        this.emit('render');
        return true;
    }

    repinContactFromHit(contact, anchorBody, hit, options = {}) {
        if (!contact || !this.contacts.includes(contact) || !this.bodies.includes(anchorBody)) return false;
        if (anchorBody.id !== contact.b?.body_id) return false;
        const anchor = contactAnchorFromHit(anchorBody, hit, {
            offset: contact.b?.offset ?? defaultContactOffset(this.findChain(this.findBody(contact.a?.body_id), contact.a?.chain)),
            rayOrigin: options.rayOrigin ?? null,
        });
        if (!anchor) return false;
        contact.b = anchor;
        contact.enabled = true;
        contact._paused = false;
        this.resolveContacts();
        this.updateContactMarkers();
        this.refreshControlAppearance();
        this.commit();
        this.record();
        this.emit('contacts');
        this.emit('selection');
        this.emit('render');
        return true;
    }

    setContactEnabled(contact, enabled, { record = true, commit = true, emit = true } = {}) {
        const index = this.contacts.indexOf(contact);
        if (index < 0) return false;
        const next = enabled === true;
        const current = contact.enabled !== false;
        if (current === next) return false;
        contact.enabled = next;
        contact._paused = !next;
        this.resolveContacts();
        this.updateContactMarkers();
        this.refreshControlAppearance();
        if (commit) this.commit();
        if (record) this.record();
        if (emit) {
            this.emit('contacts');
            this.emit('selection');
        }
        this.emit('render');
        return true;
    }

    setContactOffset(contact, value, { finish = true } = {}) {
        if (!this.contacts.includes(contact) || typeof value !== 'number' || !Number.isFinite(value)) return false;
        const next = clampContactOffset(value, contact.b.offset);
        let changed = false;
        if (contact.b.offset !== next) {
            contact.b.offset = next;
            changed = true;
            this.resolveContacts();
            this.updateContactMarkers();
            this.refreshControlAppearance();
            this.commit();
            this.emit('render');
        }
        if (finish) {
            this.record();
            this.emit('contacts');
        }
        return changed;
    }

    flipContactNormal(contact) {
        if (!this.contacts.includes(contact)) return false;
        contact.b.normal_sign = contact.b.normal_sign === -1 ? 1 : -1;
        this.resolveContacts();
        this.updateContactMarkers();
        this.refreshControlAppearance();
        this.commit();
        this.record();
        this.emit('contacts');
        this.emit('render');
        return true;
    }

    setContactLocalOffset(contact, offset, { finish = true } = {}) {
        if (!this.contacts.includes(contact) || !Array.isArray(offset) || offset.length !== 3 || !offset.every(Number.isFinite)) return false;
        const next = offset.map(value => Math.max(-2, Math.min(2, value)));
        const current = contact.a.local_offset ?? [0, 0, 0];
        const changed = !current.every((value, index) => value === next[index]);
        if (changed) {
            contact.a.local_offset = next;
            this.resolveContacts();
            this.updateContactMarkers();
            this.refreshControlAppearance();
            this.commit();
            this.emit('render');
        }
        if (finish) {
            this.record();
            this.emit('contacts');
        }
        return changed;
    }

    removeContact(contact, { record = true, commit = true, emit = true } = {}) {
        const index = this.contacts.indexOf(contact);
        if (index < 0) return false;
        this.contacts.splice(index, 1);
        if (this.selectedContact === contact) this.selectedContact = null;
        if (this.hoveredContact === contact) this.hoveredContact = null;
        this.resolveContacts();
        this.updateContactMarkers();
        this.refreshControlAppearance();
        if (commit) this.commit();
        if (record) this.record();
        if (emit) {
            this.emit('contacts');
            this.emit('selection');
        }
        this.emit('render');
        return true;
    }

    deleteContact(contact = this.selectedContact) {
        if (!contact) return false;
        return this.removeContact(contact);
    }

    resolveContacts() {
        if (this.disposed) return false;
        if (!Array.isArray(this.contacts) || !this.contacts.length) {
            if (this.contactMarkerMap?.size || this.contactPreview) this.updateContactMarkers();
            return false;
        }
        const solved = solveContacts(this);
        this.updateContactMarkers();
        return solved;
    }

    updateContactMarkers() {
        if (!this.contactOverlay || !this.contactMarkers || !this.contactLinks) return;
        for (const body of this.bodies) body.rootControl.updateMatrixWorld(true);
        const seen = new Set();
        for (const contact of this.contacts) {
            seen.add(contact.id);
            let marker = this.contactMarkerMap.get(contact.id);
            if (!marker) {
                marker = new T.Mesh(
                    new T.SphereGeometry(.018, 12, 8),
                    new T.MeshBasicMaterial({ color: 0x57e0af, depthTest: false, depthWrite: false, transparent: true }),
                );
                marker.renderOrder = 6;
                marker.userData = { contact, baseRadius: .018, pixelRadius: 7, hitRadiusPx: 14 };
                const lineGeometry = new T.BufferGeometry();
                lineGeometry.setAttribute('position', new T.BufferAttribute(new Float32Array(6), 3));
                const line = new T.Line(lineGeometry, new T.LineBasicMaterial({ color: 0x57e0af, transparent: true, opacity: .65, depthTest: false, depthWrite: false }));
                line.renderOrder = 5;
                line.frustumCulled = false;
                marker.userData.line = line;
                this.contactMarkers.add(marker);
                this.contactLinks.add(line);
                this.contactMarkerMap.set(contact.id, marker);
            }
            marker.userData.contact = contact;
            const anchorBody = this.findBody(contact.b.body_id);
            const anchor = anchorBody ? resolveSurfaceAnchor(anchorBody, contact.b) : null;
            const bodyA = this.findBody(contact.a.body_id);
            const chain = this.findChain(bodyA, contact.a.chain);
            const contactWorld = bodyA && chain ? resolveChainContactPointWorld(bodyA, chain, contact.a.local_offset) : null;
            const line = marker.userData.line;
            if (!anchor) {
                marker.visible = false;
                if (line) line.visible = false;
                continue;
            }
            marker.visible = true;
            marker.position.copy(anchor.point);
            if (line) {
                if (contactWorld) {
                    line.visible = true;
                    const positions = line.geometry.attributes.position;
                    positions.setXYZ(0, contactWorld.x, contactWorld.y, contactWorld.z);
                    positions.setXYZ(1, anchor.point.x, anchor.point.y, anchor.point.z);
                    positions.needsUpdate = true;
                } else {
                    line.visible = false;
                }
            }
        }
        for (const [id, marker] of [...this.contactMarkerMap]) {
            if (seen.has(id)) continue;
            const line = marker.userData?.line;
            if (line) {
                line.removeFromParent();
                line.geometry?.dispose?.();
                line.material?.dispose?.();
            }
            marker.removeFromParent();
            marker.geometry?.dispose?.();
            marker.material?.dispose?.();
            this.contactMarkerMap.delete(id);
        }
        this.updateContactPreviewMarker();
        this.contactOverlay.visible = this.contactMode === true;
        this.paintContactMarkers();
    }

    updateContactPreviewMarker() {
        const marker = this.contactPreviewMarker;
        const line = this.contactPreviewLine;
        if (!marker) return;
        const preview = this.contactPreview;
        if (!preview?.contact || !preview.valid) {
            marker.visible = false;
            if (line) line.visible = false;
            return;
        }
        const contact = preview.contact;
        const anchorBody = this.findBody(contact.b?.body_id);
        const bodyA = this.findBody(contact.a?.body_id);
        const chain = this.findChain(bodyA, contact.a?.chain);
        const anchor = anchorBody && anchorBody.bodyMesh ? resolveSurfaceAnchor(anchorBody, contact.b) : null;
        const contactWorld = bodyA && chain ? resolveChainContactPointWorld(bodyA, chain, contact.a.local_offset) : null;
        if (!anchor) {
            marker.visible = false;
            if (line) line.visible = false;
            return;
        }
        const color = preview.reached ? 0x57e0af : 0xff5f5f;
        marker.visible = true;
        marker.position.copy(anchor.point);
        marker.material.color.setHex(color);
        marker.material.opacity = .72;
        if (line) {
            if (contactWorld) {
                line.visible = true;
                const positions = line.geometry.attributes.position;
                positions.setXYZ(0, contactWorld.x, contactWorld.y, contactWorld.z);
                positions.setXYZ(1, anchor.point.x, anchor.point.y, anchor.point.z);
                positions.needsUpdate = true;
                line.material.color.setHex(color);
                line.material.opacity = .45;
            } else line.visible = false;
        }
    }

    contactMarkerColor(contact) {
        const paused = contact.enabled === false || contact._paused;
        if (paused) {
            if (contact === this.hoveredContact) return 0x8be9fd;
            if (contact === this.selectedContact) return 0xd7dde8;
            return 0x8a93a0;
        }
        if (contact._reached === false || contact._invalid) return 0xff5f5f;
        if (contact === this.selectedContact) return 0xffd166;
        if (contact === this.hoveredContact) return 0x8be9fd;
        return 0x57e0af;
    }

    paintContactMarkers() {
        for (const marker of this.contactMarkers?.children ?? []) {
            const contact = marker.userData?.contact;
            if (!contact) continue;
            const paused = contact.enabled === false || contact._paused;
            const color = this.contactMarkerColor(contact);
            marker.material?.color?.setHex?.(color);
            marker.material.opacity = paused ? .65 : 1;
            const line = marker.userData?.line;
            if (line?.material?.color) {
                line.material.color.setHex(color);
                line.material.opacity = paused ? .35 : .65;
            }
        }
    }

    captureDragState(object) {
        const primary = object?.userData?.poseBody ?? this.selectedBody;
        const bodies = new Set(primary ? [primary] : []);
        for (const contact of this.contacts) {
            for (const id of [contact.a.body_id, contact.b.body_id]) {
                const body = this.findBody(id);
                if (body) bodies.add(body);
            }
        }
        return {
            bodies: [...bodies].filter(body => this.bodies.includes(body)).map(body => ({ body, snapshot: this.bodySnapshot(body) })),
            contacts: cloneContacts(this.contacts),
            selected_contact_id: this.selectedContact?.id ?? null,
        };
    }

    restoreDragState(state) {
        if (!state) return;
        for (const entry of state.bodies ?? []) {
            if (this.bodies.includes(entry.body)) this.restoreBody(entry.body, entry.snapshot);
        }
        this.contacts = normalizeStoredContacts(this, state.contacts);
        this.selectedContact = state.selected_contact_id
            ? this.contacts.find(contact => contact.id === state.selected_contact_id) ?? null
            : null;
        this.hoveredContact = null;
        this.resolveContacts();
        this.updateContactMarkers();
        this.refreshControlAppearance();
        this.emit('transform');
        this.emit('contacts');
        this.emit('render');
    }

    preparePelvisIK() {
        // Re-arm FK-edited (or old saved inactive) limbs BEFORE pelvis motion,
        // matching the current pose rather than moving the targets with it.
        this.updateProceduralRotations();
        this.rootControl.updateMatrixWorld(true);
        for (const chain of this.chains) {
            if (!chain.enabled) {
                this.syncFKChain(chain, true);
                chain.enabled = true;
            }
        }
    }

    pickObjectAt(clientX, clientY, canvas, camera = this.camera, aspect = null) {
        if (this.loading || !canvas || !camera) return null;
        if (Number.isFinite(aspect) && aspect > 0 && camera.aspect !== aspect) {
            camera.aspect = aspect;
            camera.updateProjectionMatrix();
        }
        this.updateAllMarkers();
        this.scene.updateMatrixWorld(true);
        camera.updateMatrixWorld(true);
        return pickPoseAt(this, clientX, clientY, canvas, camera);
    }

    setHoverObject(object) {
        const next = object ?? null;
        if (this.hovered === next) return;
        this.hovered = next;
        this.refreshControlAppearance();
        this.emit('render');
    }

    mirrorPartner(object) {
        const body = object?.userData?.poseBody;
        if (!body?.mirrorX) return null;
        if (object.userData.chain) {
            const chain = mirrorChainFor(body, object.userData.chain);
            return chain?.[object.userData.kind] ?? null;
        }
        if (object.isBone && !object.userData.rootController) {
            const index = pairedBoneIndex(body, object.userData.index);
            return index === null ? null : body.bones[index] ?? null;
        }
        return null;
    }

    refreshControlAppearance() {
        const active = this.selectedBody;
        const selected = this.selected;
        const hovered = this.hovered;
        const selectedPartner = this.mirrorPartner(selected);
        const hoverPartner = this.mirrorPartner(hovered);
        for (const body of this.bodies) {
            const opacity = active ? (body === active ? 1 : (this.contactMode ? .8 : .45)) : .75;
            const paint = (source, target, baseColor) => {
                const material = source?.material;
                if (!material?.color) return;
                let color = baseColor;
                if (target === selected) color = CONTROL_SELECTED_COLOR;
                else if (target === hovered) color = CONTROL_HOVER_COLOR;
                else if (target === selectedPartner || target === hoverPartner) color = CONTROL_PARTNER_COLOR;
                material.color.copy(color);
                material.opacity = opacity;
            };
            for (const marker of body.markers?.children ?? []) {
                paint(marker, marker.userData.object, marker.userData.baseColor);
            }
            for (const handle of body.handles?.children ?? []) {
                paint(handle, handle, handle.userData.baseColor);
            }
            if (body.rootMarker) paint(body.rootMarker, body.rootControl, body.material?.color ?? new T.Color(0xffffff));
        }
        this.paintContactMarkers();
    }

    updateHandleScales(camera, viewportHeight) {
        if (!camera || !Number.isFinite(viewportHeight) || viewportHeight <= 0) return;
        const pixelWorld = 2 * Math.tan(T.MathUtils.degToRad(camera.fov * .5)) / viewportHeight;
        const selected = this.selected;
        const hovered = this.hovered;
        const selectedPartner = this.mirrorPartner(selected);
        const hoverPartner = this.mirrorPartner(hovered);
        for (const body of this.bodies) {
            const sources = [...(body.markers?.children ?? []), ...(body.handles?.children ?? [])];
            for (const source of sources) {
                const baseRadius = source.userData.baseRadius;
                if (!baseRadius) continue;
                source.getWorldPosition(_handleWorld);
                const distance = camera.position.distanceTo(_handleWorld);
                const target = source.userData.object ?? source;
                const emphasis = target === selected || target === hovered ? 1.35
                    : (target === selectedPartner || target === hoverPartner ? 1.18 : 1);
                const desiredPx = source.userData.pixelRadius ?? 5.5;
                const scale = T.MathUtils.clamp(desiredPx * Math.max(distance, .01) * pixelWorld / baseRadius * emphasis, .05, 100);
                source.scale.setScalar(scale);
            }
        }
        for (const marker of this.contactMarkers?.children ?? []) {
            const baseRadius = marker.userData?.baseRadius;
            if (!baseRadius) continue;
            marker.getWorldPosition(_handleWorld);
            const distance = camera.position.distanceTo(_handleWorld);
            const desiredPx = marker.userData.pixelRadius ?? 7;
            const scale = T.MathUtils.clamp(desiredPx * Math.max(distance, .01) * pixelWorld / baseRadius, .05, 100);
            marker.scale.setScalar(scale);
        }
    }

    setBodyMirror(body, enabled) {
        if (this.loading || this.disposed || !this.bodies.includes(body)) return false;
        const next = enabled === true;
        if (body.mirrorX === next) return false;
        body.mirrorX = next;
        this.refreshControlAppearance();
        this.commit();
        this.emit('settings');
        this.emit('render');
        return true;
    }

    setFloorVisible(visible) {
        this.grid.visible = !!visible;
        this.floorVisible = this.grid.visible;
        this.emit('settings');
        this.emit('render');
    }

    setOutlineVisible(visible) {
        this.outlineEnabled = !!visible;
        this.emit('settings');
        this.emit('render');
    }

    setLightDirection(direction) {
        this.keyLight.position.copy(this.keyLight.target.position).addScaledVector(direction.clone().normalize(), 5);
        this.emit('settings');
        this.emit('render');
    }

    setBodyColor(color) {
        if (!validBodyColor(color) || !this.material) return false;
        this.material.color.set(color);
        this.rootMarker?.material.color.copy(this.material.color);
        return true;
    }

    applyBodyColor(body, color, finish = false) {
        if (this.loading || this.disposed || !this.bodies.includes(body) || !validBodyColor(color)) return false;
        this.withBody(body, () => this.setBodyColor(color));
        this.commit();
        if (finish) this.record();
        return true;
    }

    setBodyRootSize(body, value, finish = true) {
        if (this.loading || this.disposed || !this.bodies.includes(body) || !Number.isFinite(value) || value <= 0) return false;
        if (finish) this.record();
        const scale = body.rootControl.scale, current = Math.cbrt(scale.x * scale.y * scale.z);
        // A uniform multiplier must not erase nonuniform proportions authored
        // with the gizmo. Clamp the multiplier, not each component separately.
        const factor = T.MathUtils.clamp(
            T.MathUtils.clamp(value, .001, 1000) / current,
            1.000001e-6 / Math.min(scale.x, scale.y, scale.z),
            1000 / Math.max(scale.x, scale.y, scale.z),
        );
        scale.multiplyScalar(factor);
        this.withBody(body, () => this.updateMarkers());
        this.resolveContacts();
        this.commit();
        this.emit('transform');
        if (finish) this.record();
        return true;
    }

    setFov(value) {
        if (!Number.isFinite(value)) return false;
        const fov = T.MathUtils.clamp(value, MIN_FOV, MAX_FOV);
        if (this.camera.fov === fov) return false;
        this.camera.fov = fov;
        this.camera.updateProjectionMatrix();
        this.emit('settings');
        this.emit('camera');
        this.emit('render');
        this.commit();
        return true;
    }

    saveCameraView() {
        if (this.loading || this.disposed) return false;
        const view = { position: this.camera.position.toArray(), target: this.cameraTarget.toArray(), fov: this.camera.fov };
        if (!validCameraView(view)) return false;
        this.savedCamera = copyCameraView(view);
        this.commit();
        this.emit('settings');
        this.setStatus('Camera view saved.');
        return true;
    }

    loadCameraView() {
        if (this.loading || this.disposed || !validCameraView(this.savedCamera)) return false;
        const view = this.savedCamera;
        this.camera.position.fromArray(view.position);
        this.cameraTarget.fromArray(view.target);
        this.camera.fov = view.fov;
        this.camera.updateProjectionMatrix();
        this.emit('settings');
        this.emit('camera');
        this.emit('render');
        this.commit();
        this.setStatus('Saved camera view loaded.');
        return true;
    }

    resetView() {
        if (this.loading || this.disposed) return false;
        this.camera.position.set(0, 1.2, 5.2);
        this.cameraTarget.set(0, .95, 0);
        this.camera.fov = DEFAULT_FOV;
        this.camera.updateProjectionMatrix();
        this.emit('settings');
        this.emit('camera');
        this.emit('render');
        this.commit();
        return true;
    }

    chainAffectedByBone(chain, bone) {
        if (bone === this.bones[chain.ids[1]]) return true;
        for (let ancestor = this.bones[chain.ids[0]]; ancestor && ancestor !== this.rootControl; ancestor = ancestor.parent) {
            if (ancestor === bone) return true;
        }
        return false;
    }

    applyGizmoTransform(object, mode, { commit = true } = {}) {
        if (!object || !this.chains) return;
        if (mode === 'scale') {
            for (const axis of ['x', 'y', 'z']) {
                object.scale[axis] = T.MathUtils.clamp(Number.isFinite(object.scale[axis]) ? object.scale[axis] : 1, .001, 1000);
            }
        }
        const body = object.userData.poseBody ?? this.bodyContext;
        if (object.userData.chain) {
            const chain = object.userData.chain;
            chain.enabled = true;
            if (body?.mirrorX) {
                const partner = mirrorChainFor(body, chain);
                if (partner) {
                    partner.enabled = true;
                    // Moving a target carries its pole first; mirror the final
                    // positions so both arms/legs keep the same bend plane.
                    this.followPole(chain);
                    this.rootControl.updateMatrixWorld(true);
                    const frame = body.chainMirrorFrames?.get(chain) ?? this.rootControl;
                    mirrorHandlePair(chain, partner, this.rootControl, frame);
                }
            }
        } else if (object.isBone && !object.userData.rootController) {
            const partnerBone = body?.mirrorX
                ? body.bones[pairedBoneIndex(body, object.userData.index) ?? -1] ?? null
                : null;
            if (partnerBone) mirrorBoneRotation(object, partnerBone);
            this.updateProceduralRotations();
            this.rootControl.updateMatrixWorld(true);
            for (const chain of this.chains) {
                // A rotated shoulder/clavicle/spine also changes its descendant
                // limb. End-joint rotation alone never rotates the pole.
                const affectsSource = this.chainAffectedByBone(chain, object);
                // Pelvis translation retains the existing planted-IK behavior.
                if (object === this.pelvisBone && mode === 'translate') continue;
                const partnerChain = partnerBone ? mirrorChainFor(body, chain) : null;
                const affectsPartner = partnerChain && partnerBone
                    ? this.chainAffectedByBone(partnerChain, partnerBone)
                    : false;
                if (affectsSource) {
                    if (this.isChainAnchored(body, chain)) {
                        chain.enabled = true;
                    } else {
                        if (chain.enabled) chain.poleDistance = Math.max(.01, chain.pole.position.distanceTo(this.chainFrame(chain).points[1]));
                        chain.enabled = false;
                        this.syncFKChain(chain, true);
                    }
                }
                if (affectsPartner) {
                    if (this.isChainAnchored(body, partnerChain)) {
                        partnerChain.enabled = true;
                    } else {
                        if (partnerChain.enabled) partnerChain.poleDistance = Math.max(.01, partnerChain.pole.position.distanceTo(this.chainFrame(partnerChain).points[1]));
                        partnerChain.enabled = false;
                        this.syncFKChain(partnerChain, true);
                    }
                }
            }
        }
        this.refreshChainLengths();
        this.solveIK();
        this.updateMarkers();
        this.resolveContacts();
        if (commit) this.commit();
        this.emit('transform');
        if (!commit) this.emit('render');
    }

    restoreTransientBody(body, snapshot) {
        if (!body || !snapshot) return;
        this.restoreBody(body, snapshot);
        this.resolveContacts();
        this.refreshControlAppearance();
        this.emit('transform');
        this.emit('render');
    }

    refreshChainLengths() {
        this.rootControl.updateMatrixWorld(true);
        for (const chain of this.chains) {
            const [a, b, c] = this.chainFrame(chain).points;
            chain.lengths = [a.distanceTo(b), b.distanceTo(c)];
        }
    }

    applySAMPose(body, data) {
        const positiveScale = s => finiteVector(s, 3) && s.every(x => x > 1e-6 && x <= 1000);
        if (!this.bodies.includes(body) || body.source !== 'MHR' || !body.shape?.enabled || data?.version !== 1 || data.source !== 'MHR' ||
            !validMHRShape(data.shape) || data.joints?.length !== body.bones.length || data.parents?.length !== body.bones.length ||
            !data.joints.every(j => finiteVector(j.position, 3) && finiteVector(j.quaternion, 4) && j.quaternion.some(x => x !== 0) && positiveScale(j.scale)) ||
            !data.parents.every((parent, i) => parent === body.bones.indexOf(body.bones[i].parent))) {
            throw Error('Incompatible SAM MHR pose.');
        }
        this.record();
        const before = this.bodySnapshot(body), selected = this.selectedBody === body;
        try {
            this.withBody(body, () => {
                this.shape.restore(data.shape);
                data.joints.forEach((joint, index) => {
                    const bone = this.bones[index];
                    if (bone.parent.isBone) bone.position.fromArray(joint.position);
                    bone.quaternion.fromArray(joint.quaternion).normalize();
                    bone.scale.fromArray(joint.scale);
                });
                // Preserve the scene's placement: native root translation contains
                // estimated camera positioning, not the editor root controller.
                for (const rule of this.proceduralRotations) rule.offset = new T.Quaternion();
                const imported = this.proceduralRotations.map(rule => this.bones[rule.bone].quaternion.clone());
                this.updateProceduralRotations();
                this.proceduralRotations.forEach((rule, i) => {
                    rule.offset = this.bones[rule.bone].quaternion.clone().invert().multiply(imported[i]);
                });
                this.updateProceduralRotations();
                this.refreshChainLengths();
                for (const chain of this.chains) {
                    chain.fkFrame = null;
                    chain.bendLocal = null;
                    chain.axisLocal = null;
                    this.syncFKChain(chain, true);
                    chain.enabled = true;
                }
                this.updateMarkers();
            });
            this.commit();
            this.record();
            if (selected) this.selectObject(body.rootControl);
        } catch (error) {
            this.restoreBody(body, before);
            this.commit();
            throw error;
        }
    }

    rigRotation(object) {
        const rotation = new T.Quaternion();
        for (let current = object; current && current !== this.rootControl; current = current.parent) rotation.premultiply(current.quaternion);
        return rotation;
    }

    chainFrame(chain) {
        return {
            points: chain.ids.map(i => this.handles.worldToLocal(this.bones[i].getWorldPosition(v(0, 0, 0)))),
            rotation: this.rigRotation(this.bones[chain.ids[0]]),
        };
    }

    rememberChainPose(chain) {
        chain.fkFrame = this.chainFrame(chain);
        const [root, joint, end] = chain.fkFrame.points, axis = end.clone().sub(root);
        if (axis.lengthSq() < 1e-12) axis.copy(chain.axisLocal?.clone().applyQuaternion(chain.fkFrame.rotation) ?? joint.clone().sub(root));
        axis.normalize();
        const bend = chain.pole.position.clone().sub(root);
        bend.addScaledVector(axis, -bend.dot(axis));
        if (bend.lengthSq() > 1e-12) chain.bendLocal = bend.normalize().applyQuaternion(chain.fkFrame.rotation.clone().invert());
        chain.axisLocal = axis.applyQuaternion(chain.fkFrame.rotation.clone().invert());
    }

    syncFKChain(chain, force = false) {
        const frame = this.chainFrame(chain), previous = chain.fkFrame;
        if (!force && previous && frame.points.every((p, i) => p.distanceToSquared(previous.points[i]) < 1e-16) &&
            1 - Math.abs(frame.rotation.dot(previous.rotation)) < 1e-14) return;
        const [root, joint, end] = frame.points, axis = end.clone().sub(root);
        if (axis.lengthSq() < 1e-12) axis.copy(chain.axisLocal?.clone().applyQuaternion(frame.rotation) ?? joint.clone().sub(root));
        axis.normalize();
        const bend = joint.clone().sub(root);
        bend.addScaledVector(axis, -bend.dot(axis));
        // At full extension the bend plane is undefined. Carry the last stable
        // plane in the upper bone's frame, including FK twist, instead of +Z.
        if (bend.length() < (chain.lengths[0] + chain.lengths[1]) * 1e-4) {
            bend.copy(chain.bendLocal?.clone().applyQuaternion(frame.rotation) ?? chain.pole.position.clone().sub(root));
            bend.addScaledVector(axis, -bend.dot(axis));
        }
        if (bend.lengthSq() < 1e-12) {
            bend.set(0, 0, 1).addScaledVector(axis, -axis.z);
            if (bend.lengthSq() < 1e-12) bend.set(1, 0, 0);
        }
        chain.target.position.copy(end);
        chain.lastTarget.copy(end);
        chain.pole.position.copy(joint).addScaledVector(bend.normalize(), chain.poleDistance);
        this.rememberChainPose(chain);
    }

    updateProceduralRotations() {
        // MHR's twist supports have pose-driven counter-rotations. Leaving them
        // frozen in parent space inverts triangles near hips/shoulders on bends.
        // Native Momentum XYZ is extrinsic: Three's equivalent order is ZYX.
        for (const [index, input] of this.proceduralInputs ?? []) {
            input.angles.setFromQuaternion(input.inverseBind.clone().multiply(this.bones[index].quaternion), 'ZYX');
        }
        for (const rule of this.proceduralRotations ?? []) {
            const angles = rule.axes.map(axis => axis.reduce((sum, [index, component, weight]) => sum + this.proceduralInputs.get(index).angles[['x', 'y', 'z'][component]] * weight, 0));
            this.bones[rule.bone].quaternion.copy(rule.bind).multiply(new T.Quaternion().setFromEuler(new T.Euler(...angles, 'ZYX')));
            if (rule.offset) this.bones[rule.bone].quaternion.multiply(rule.offset);
        }
    }

    solveIK() {
        if (!this.rootControl) return;
        this.rootControl.updateMatrixWorld(true);
        for (const chain of this.chains) {
            if (!chain.enabled) continue;
            this.followPole(chain);
            const [a, b, c] = chain.ids.map(i => this.bones[i]), endRotation = this.rigRotation(c);
            // Solve in root-controller space. Root nonuniform scale/rotation
            // must transform the rig and targets together, not distort IK math.
            const aim = (bone, child, target) => {
                const origin = bone.position;
                const current = bone.parent.worldToLocal(child.getWorldPosition(v(0, 0, 0))).sub(origin).normalize();
                const direction = bone.parent.worldToLocal(this.handles.localToWorld(target.clone())).sub(origin).normalize();
                bone.quaternion.premultiply(new T.Quaternion().setFromUnitVectors(current, direction));
                bone.updateWorldMatrix(false, true);
            };
            // Nonuniform part scales can change a segment's effective length
            // when its parent rotates. Re-measure while converging, rather than
            // retaining the original rest lengths after a scale edit.
            for (let iteration = 0; iteration < 12; iteration++) {
                const [root, joint, end] = this.chainFrame(chain).points, upperRotation = this.rigRotation(a);
                chain.lengths = [root.distanceTo(joint), joint.distanceTo(end)];
                const result = solveTwoBone(root, chain.target.position, chain.pole.position, ...chain.lengths, chain.bendLocal?.clone().applyQuaternion(upperRotation), chain.axisLocal?.clone().applyQuaternion(upperRotation));
                if (joint.distanceToSquared(result.joint) < 1e-16 && end.distanceToSquared(result.end) < 1e-16) break;
                aim(a, b, result.joint);
                aim(b, c, result.end);
            }
            c.quaternion.copy(this.rigRotation(c.parent).invert().multiply(endRotation));
            this.bodyRoot.updateMatrixWorld(true);
            this.rememberChainPose(chain);
        }
    }

    followPole(chain) {
        chain.pole.position.add(chain.target.position.clone().sub(chain.lastTarget));
        chain.lastTarget.copy(chain.target.position);
    }

    updateMarkers() {
        if (!this.bones) return;
        this.updateProceduralRotations();
        this.rootControl.updateMatrixWorld(true);
        this.markers.children.forEach(m => m.position.copy(m.userData.object.getWorldPosition(v(0, 0, 0))));
        for (const { mesh, child, radius } of this.proxyParts) {
            const length = child.position.length();
            mesh.position.copy(child.position).multiplyScalar(.5);
            mesh.quaternion.setFromUnitVectors(v(0, 1, 0), child.position.clone().normalize());
            mesh.scale.set(1, Math.max(.001, length) / (1 + 2 * radius), 1);
        }
        for (const chain of this.chains) {
            if (!chain.enabled) this.syncFKChain(chain);
            const joint = this.bones[chain.ids[1]].getWorldPosition(v(0, 0, 0)), pole = chain.pole.getWorldPosition(v(0, 0, 0));
            const points = chain.poleLink.geometry.attributes.position;
            points.setXYZ(0, joint.x, joint.y, joint.z);
            points.setXYZ(1, pole.x, pole.y, pole.z);
            points.needsUpdate = true;
        }
    }

    updateAllMarkers() {
        for (const body of this.bodies) this.withBody(body, () => this.updateMarkers());
    }

    bodySnapshot(body, { editorState = true } = {}) {
        return this.withBody(body, () => {
            this.updateProceduralRotations();
            return {
                version: 1,
                id: body.id,
                body: this.gender,
                source: this.source,
                body_color: `#${this.material.color.getHexString()}`,
                ...(editorState ? { mirror_x: body.mirrorX === true } : {}),
                shape: this.shape.snapshot(),
                root_transform: {
                    position: this.rootControl.position.toArray(),
                    quaternion: this.rootControl.quaternion.toArray(),
                    scale: this.rootControl.scale.toArray(),
                },
                joints: this.bones.map(b => ({ name: b.name, position: b.position.toArray(), quaternion: b.quaternion.toArray(), scale: b.scale.toArray() })),
                procedural_offsets: this.proceduralRotations.map(rule => (rule.offset ?? new T.Quaternion()).toArray()),
                ik: this.chains.map(c => ({ name: c.name, enabled: c.enabled, target: c.target.position.toArray(), pole: c.pole.position.toArray() })),
                openpose: this.withCameraAspect(this.outputAspect(), () =>
                    this.openPose.project(this.camera, this.widget('width').value, this.widget('height').value)),
            };
        });
    }

    snapshot({ editorState = true } = {}) {
        const bodies = this.bodies.map(body => this.bodySnapshot(body, { editorState }));
        const common = {
            version: 1,
            selected_body_id: this.selectedBody?.id ?? null,
            floor_visible: this.grid.visible,
            outline_enabled: this.outlineEnabled,
            camera: { position: this.camera.position.toArray(), target: this.cameraTarget.toArray(), fov: this.camera.fov },
            lighting: { direction: this.keyLight.position.clone().sub(this.keyLight.target.position).normalize().toArray() },
        };
        if (editorState) {
            common.control_visibility = { ...this.controlVisibility };
            common.contact_mode = this.contactMode === true;
        }
        if (this.contacts.length) common.contacts = cloneContacts(this.contacts);
        if (validCameraView(this.savedCamera)) common.saved_camera = copyCameraView(this.savedCamera);
        // Preserve the original one-body format for existing workflows/callers.
        return bodies.length === 1
            ? { ...bodies[0], ...common }
            : { ...common, bodies, openpose: { version: 2, width: this.widget('width').value, height: this.widget('height').value, people: bodies.map(body => body.openpose) } };
    }

    validBodyState(data, body = this.bodyContext) {
        if (data?.root_transform?.scale !== undefined && !validScale(data.root_transform.scale)) return false;
        if (data?.joints?.some(j => j?.scale !== undefined && (!finiteVector(j.scale, 3) || !j.scale.every(s => s > 1e-6 && s <= 1000)))) return false;
        if (data?.procedural_offsets !== undefined && (!Array.isArray(data.procedural_offsets) || data.procedural_offsets.length !== (body?.proceduralRotations?.length ?? body?.proceduralCount ?? 0) || !data.procedural_offsets.every(q => finiteVector(q, 4) && q.some(x => x !== 0)))) return false;
        return !!body && data?.version === 1 && data.body === body.gender && data.source === body.source &&
            (data.body_color === undefined || validBodyColor(data.body_color)) &&
            (data.mirror_x === undefined || typeof data.mirror_x === 'boolean') &&
            (data.shape === undefined || validMHRShape(data.shape)) &&
            (data.root_transform === undefined || (finiteVector(data.root_transform?.position, 3) && finiteVector(data.root_transform?.quaternion, 4) && data.root_transform.quaternion.some(x => x !== 0))) &&
            Array.isArray(data.joints) && data.joints.length === body.bones.length &&
            data.joints.every((j, i) => j?.name === body.bones[i].name && finiteVector(j.position, 3) && finiteVector(j.quaternion, 4) && j.quaternion.some(x => x !== 0)) &&
            Array.isArray(data.ik) && data.ik.length === body.chains.length &&
            data.ik.every((c, i) => c?.name === body.chains[i].name && typeof c.enabled === 'boolean' && finiteVector(c.target, 3) && finiteVector(c.pole, 3));
    }

    validPose(data) {
        if (data?.outline_enabled !== undefined && typeof data.outline_enabled !== 'boolean') return false;
        if (data?.camera?.fov !== undefined && !validFov(data.camera.fov)) return false;
        if (data?.control_visibility !== undefined && (typeof data.control_visibility !== 'object' ||
            data.control_visibility === null || Array.isArray(data.control_visibility) ||
            !CONTROL_GROUPS.every(group => data.control_visibility[group] === undefined || typeof data.control_visibility[group] === 'boolean'))) return false;
        if (data?.contact_mode !== undefined && typeof data.contact_mode !== 'boolean') return false;
        if (data?.version !== 1 || !finiteVector(data.camera?.position, 3) || !finiteVector(data.camera?.target, 3) ||
            (data.floor_visible !== undefined && typeof data.floor_visible !== 'boolean') ||
            (data.lighting !== undefined && (!finiteVector(data.lighting?.direction, 3) || !data.lighting.direction.some(x => x !== 0)))) return false;
        const bodyIds = Array.isArray(data.bodies)
            ? data.bodies.map(body => body?.id).filter(id => typeof id === 'string')
            : (typeof data.id === 'string' ? [data.id] : []);
        if (data.contacts !== undefined && !validContacts(data.contacts, bodyIds)) return false;
        const description = state => this.bodies.find(body => body.id === state.id && body.source === state.source && body.gender === state.body) ?? this.bodyAssets.get(`${state.source}:${state.body}`)?.validation;
        if (data.contacts !== undefined && Array.isArray(data.bodies)) {
            for (const contact of data.contacts) {
                const record = data.bodies.find(body => body?.id === contact.a.body_id);
                const info = record ? description(record) : null;
                const chains = info?.chains;
                if (chains && !chains.some(chain => chain.name === contact.a.chain)) return false;
            }
        }
        if (!Array.isArray(data.bodies)) return this.validBodyState(data, description(data) ?? this.bodyContext);
        const ids = data.bodies.map(body => body?.id);
        return data.bodies.length <= 256 && ids.every(id => typeof id === 'string' && id.length > 0 && id.length <= 80) && new Set(ids).size === ids.length &&
            (data.selected_body_id === null || ids.includes(data.selected_body_id)) &&
            data.bodies.every(body => this.validBodyState(body, description(body)));
    }

    restoreBody(body, data) {
        if (typeof data.mirror_x === 'boolean') body.mirrorX = data.mirror_x;
        this.withBody(body, () => {
            this.setBodyColor(data.body_color ?? DEFAULT_BODY_COLOR);
            this.shape.restore(data.shape);
            this.rootControl.position.fromArray(data.root_transform?.position ?? [0, 0, 0]);
            this.rootControl.quaternion.fromArray(data.root_transform?.quaternion ?? [0, 0, 0, 1]).normalize();
            this.rootControl.scale.fromArray(data.root_transform?.scale ?? [1, 1, 1]);
            this.proceduralRotations.forEach((rule, index) => {
                rule.offset = new T.Quaternion().fromArray(data.procedural_offsets?.[index] ?? [0, 0, 0, 1]).normalize();
            });
            data.joints?.forEach((joint, index) => {
                this.bones[index].position.fromArray(joint.position);
                this.bones[index].quaternion.fromArray(joint.quaternion).normalize();
                this.bones[index].scale.fromArray(joint.scale ?? Array(3).fill(body.prepared.data.localTransforms?.[index]?.scale ?? 1));
            });
            data.ik?.forEach((chain, index) => {
                this.chains[index].enabled = chain.enabled;
                this.chains[index].target.position.fromArray(chain.target);
                this.chains[index].pole.position.fromArray(chain.pole);
                this.chains[index].lastTarget.copy(this.chains[index].target.position);
            });
            this.updateProceduralRotations();
            this.refreshChainLengths();
            for (const chain of this.chains) {
                this.rememberChainPose(chain);
                chain.poleDistance = Math.max(.01, chain.pole.position.distanceTo(chain.fkFrame.points[1]));
            }
            this.solveIK();
            this.updateMarkers();
        });
    }

    restoreSceneSettings(data, { preserveCamera = false } = {}) {
        if (!preserveCamera) {
            this.savedCamera = validCameraView(data.saved_camera) ? copyCameraView(data.saved_camera) : null;
            this.camera.fov = validFov(data.camera?.fov) ? data.camera.fov : DEFAULT_FOV;
            this.camera.updateProjectionMatrix();
            if (finiteVector(data.camera?.position, 3) && finiteVector(data.camera?.target, 3)) {
                this.camera.position.fromArray(data.camera.position);
                this.cameraTarget.fromArray(data.camera.target);
            }
        }
        if (finiteVector(data.lighting?.direction, 3) && data.lighting.direction.some(x => x !== 0)) {
            this.setLightDirection(v(...data.lighting.direction));
        }
        this.setFloorVisible(data.floor_visible ?? true);
        this.setOutlineVisible(data.outline_enabled ?? false);
        this.emit('camera');
    }

    restore(data) {
        if (!this.validPose(data)) throw Error('Invalid saved pose scene.');
        const records = Array.isArray(data.bodies) ? data.bodies : [{ ...data, id: data.id ?? this.bodyContext?.id ?? `body-${++this.nextBodyId}` }];
        const ids = new Set(records.map(item => item.id));
        for (const body of [...this.bodies]) if (!ids.has(body.id)) this.destroyBody(body);
        for (const record of records) {
            let body = this.bodies.find(item => item.id === record.id);
            if (body && (body.source !== record.source || body.gender !== record.body)) {
                this.destroyBody(body);
                body = null;
            }
            if (!body) {
                const prepared = this.bodyAssets.get(`${record.source}:${record.body}`);
                if (!prepared) throw Error('Saved body asset is unavailable. Reload the editor.');
                body = this.createBody(prepared, record, record.id);
            } else this.restoreBody(body, record);
        }
        this.bodies.sort((a, b) => records.findIndex(record => record.id === a.id) - records.findIndex(record => record.id === b.id));
        if (typeof data.contact_mode === 'boolean') this.contactMode = data.contact_mode;
        this.contacts = normalizeStoredContacts(this, data.contacts);
        for (const contact of this.contacts) {
            const number = Number(String(contact.id).match(/^contact-(\d+)$/)?.[1]) || 0;
            this.nextContactId = Math.max(this.nextContactId ?? 0, number);
        }
        this.selectedContact = null;
        this.hoveredContact = null;
        this.contactPreview = null;
        // Undo/redo restores poses and scene settings, but the output camera
        // belongs to the node and must stay where the user placed it.
        this.restoreSceneSettings(data, { preserveCamera: true });
        this.resolveContacts();
        this.updateContactMarkers();
        const selected = data.selected_body_id === null ? null : this.bodies.find(body => body.id === data.selected_body_id) ?? this.bodies[0];
        if (selected) {
            this.activateBody(selected);
            this.selectObject(selected.rootControl);
        } else {
            this.activeBody = this.bodies[0] ?? null;
            this.useBody(this.activeBody);
            this.selectScene();
        }
        this.syncCameraAspect();
        this.emit('structure');
        this.emit('settings');
        this.emit('contacts');
        this.emit('size');
        this.emit('render');
    }

    invalidateRegionPainter() {
        this.regionRevision = (this.regionRevision ?? 0) + 1;
        notifyPoseRegions(this.node);
    }

    commit() {
        if (this.loading || this.disposed) return;
        this.cameraDirty = false;
        const value = JSON.stringify(this.snapshot());
        const poseWidget = this.widget('pose_data');
        const changed = value !== poseWidget?.value;
        if (poseWidget) poseWidget.value = value;
        const renderWidget = this.widget('render_data');
        if (renderWidget) renderWidget.value = '';
        this.node.setDirtyCanvas?.(true, true);
        if (changed) this.invalidateRegionPainter();
        this.emit('render');
    }

    record() {
        if (this.loading || this.disposed) return;
        // Mirror mode and other editor-state preferences persist through
        // commit(), but Undo/Redo restores poses without flipping that mode.
        const data = this.snapshot({ editorState: false });
        if (JSON.stringify(data) === JSON.stringify(this.history?.at(-1))) return;
        this.history ??= [];
        this.history.push(data);
        if (this.history.length > 50) this.history.shift();
        this.future = [];
        this.emit('history');
    }

    undo() {
        if (this.loading || this.history?.length < 2) return;
        const keep = this.selected;
        this.restore(this.history.at(-2));
        if (keep?.userData?.poseBody === this.selectedBody && this.bodies.includes(this.selectedBody)) this.selectObject(keep);
        this.future.push(this.history.pop());
        this.commit();
        this.emit('history');
    }

    redo() {
        if (this.loading || !this.future?.length) return;
        const data = this.future.at(-1);
        const keep = this.selected;
        this.restore(data);
        if (keep?.userData?.poseBody === this.selectedBody && this.bodies.includes(this.selectedBody)) this.selectObject(keep);
        this.future.pop();
        this.history.push(data);
        this.commit();
        this.emit('history');
    }

    load(saved) {
        const promise = this._load(saved);
        this.ready = promise;
        return promise;
    }

    async _load(saved) {
        this.setLoading(true);
        const loadId = this.loadId = (this.loadId || 0) + 1;
        try {
            if (!saved) {
                try {
                    saved = JSON.parse(this.widget('pose_data')?.value);
                } catch {
                    // Use the default empty scene below.
                }
            }
            saved ??= {};
            const records = Array.isArray(saved.bodies) ? saved.bodies : [saved];
            if (records.length > 256 || records.some(item => !item || typeof item !== 'object')) throw Error('Invalid body list.');
            const ids = records.map(item => item.id).filter(id => id !== undefined);
            if (ids.some(id => typeof id !== 'string' || id.length > 80) || new Set(ids).size !== ids.length) throw Error('Invalid body identifiers.');
            const prepared = await Promise.all(records.map(item => this.prepareBody(item)));
            if (this.disposed || loadId !== this.loadId) return;
            this.clearBodies();
            records.forEach((item, index) => this.createBody(prepared[index], item, item.id));
            this.applyControlVisibility(saved.control_visibility);
            this.contactMode = saved.contact_mode === true;
            this.contacts = normalizeStoredContacts(this, saved.contacts);
            for (const contact of this.contacts) {
                const number = Number(String(contact.id).match(/^contact-(\d+)$/)?.[1]) || 0;
                this.nextContactId = Math.max(this.nextContactId ?? 0, number);
            }
            this.selectedContact = null;
            this.hoveredContact = null;
            this.restoreSceneSettings(saved);
            this.resolveContacts();
            this.updateContactMarkers();
            const selected = saved.selected_body_id === null ? null : this.bodies.find(body => body.id === saved.selected_body_id) ?? this.bodies[0];
            if (selected) {
                this.activateBody(selected);
                this.selectObject(selected.rootControl);
            } else this.selectScene();
            this.updateControllerVisibility();
            this.syncCameraAspect();
        } catch (error) {
            if (loadId === this.loadId) this.setStatus(`Body load failed: ${error.message}`);
            throw error;
        } finally {
            if (loadId === this.loadId && !this.disposed) this.setLoading(false);
        }
        this.commit();
        this.invalidateRegionPainter();
        this.history = [this.snapshot({ editorState: false })];
        this.future = [];
        this.emit('structure');
        this.emit('selection');
        this.emit('settings');
        this.emit('contacts');
        this.emit('history');
        this.emit('size');
        this.emit('render');
        return true;
    }

    reset() {
        if (this.loading || this.disposed || !this.selectedBody) return false;
        const scene = this.snapshot(), shape = this.shape?.snapshot();
        const reset = {
            id: this.selectedBody.id,
            ...(shape ? { source: this.source, body: this.gender, shape } : {}),
            body_color: `#${this.material.color.getHexString()}`,
            mirror_x: this.selectedBody.mirrorX === true,
        };
        const scale = this.rootControl.scale.toArray();
        if (Array.isArray(scene.bodies)) {
            reset.root_transform = { position: this.rootControl.position.toArray(), quaternion: [0, 0, 0, 1], scale };
            scene.bodies = scene.bodies.map(body => body.id === reset.id ? reset : body);
        } else {
            Object.assign(scene, reset, {
                joints: undefined,
                ik: undefined,
                root_transform: { position: [0, 0, 0], quaternion: [0, 0, 0, 1], scale },
                source: shape ? this.source : undefined,
            });
        }
        const poseWidget = this.widget('pose_data');
        if (poseWidget) poseWidget.value = JSON.stringify(scene);
        return this.load(scene);
    }

    async addBody() {
        if (this.loading || this.disposed) return false;
        if (this.bodies.length >= 256) {
            this.setStatus('The scene supports up to 256 bodies.');
            return false;
        }
        this.record();
        const loadId = this.loadId;
        this.setLoading(true);
        try {
            const prepared = await this.prepareBody();
            if (this.disposed || loadId !== this.loadId) return false;
            const x = this.bodies.length ? Math.max(...this.bodies.map(body => body.rootControl.position.x)) + 1.2 : 0;
            const color = new T.Color().setHSL(Math.random(), .55 + Math.random() * .25, .5 + Math.random() * .15);
            const body = this.createBody(prepared, { body_color: `#${color.getHexString()}` });
            body.rootControl.position.x = x;
            this.activateBody(body);
            this.selectObject(body.rootControl);
            this.updateMarkers();
        } finally {
            if (loadId === this.loadId && !this.disposed) this.setLoading(false);
        }
        this.commit();
        this.record();
        this.emit('structure');
        this.emit('selection');
        this.emit('size');
        this.emit('render');
        return true;
    }

    deleteBody() {
        const body = this.selectedBody;
        if (this.loading || this.disposed || !body) return false;
        this.record();
        const index = this.bodies.indexOf(body);
        this.destroyBody(body);
        const removedContacts = this.contacts.some(contact => contact.a.body_id === body.id || contact.b.body_id === body.id);
        this.contacts = this.contacts.filter(contact => contact.a.body_id !== body.id && contact.b.body_id !== body.id);
        if (this.selectedContact && !this.contacts.includes(this.selectedContact)) this.selectedContact = null;
        if (this.hoveredContact && !this.contacts.includes(this.hoveredContact)) this.hoveredContact = null;
        this.resolveContacts();
        this.updateContactMarkers();
        const next = this.bodies[Math.min(index, this.bodies.length - 1)];
        if (next) {
            this.activateBody(next);
            this.selectObject(next.rootControl);
        } else {
            this.activeBody = null;
            this.useBody(null);
            this.selectScene();
            this.setStatus('No bodies · Add body to begin');
        }
        this.commit();
        this.record();
        this.emit('structure');
        if (removedContacts) this.emit('contacts');
        this.emit('ui');
        this.emit('render');
        return true;
    }

    cameraLayout(people) {
        if (!people.length) return null;
        if (!people.every(person => finiteVector(person.cam_t, 3))) return null;
        const xs = people.map(person => person.cam_t[0]);
        const zs = people.map(person => -person.cam_t[2]);
        const centerX = xs.reduce((sum, value) => sum + value, 0) / xs.length;
        const centerZ = zs.reduce((sum, value) => sum + value, 0) / zs.length;
        return people.map((_, index) => ({ x: xs[index] - centerX, z: zs[index] - centerZ }));
    }

    sideBySideLayout(count, spacing) {
        const step = Number.isFinite(spacing) && spacing > 0 ? spacing : 1.2;
        return Array.from({ length: count }, (_, index) => ({
            x: (index - (count - 1) / 2) * step,
            z: 0,
        }));
    }

    async importPoses(people, { layout = 'side_by_side' } = {}) {
        if (this.disposed) throw Error('The 3D editor has been closed.');
        if (this.loading) throw Error('The editor is busy.');
        const prepared = await this.prepareBody({ body: 'female', source: 'MHR' });
        const previous = this.snapshot();
        const previousPose = this.widget('pose_data')?.value ?? EMPTY_SCENE_JSON;
        this.record();
        this.setLoading(true);
        const bodies = [];
        try {
            this.clearBodies();
            for (const [index, person] of people.entries()) {
                const body = this.createBody(
                    prepared,
                    { body_color: BODY_COLORS[index % BODY_COLORS.length] },
                    `sam3d-${String(person.request_id ?? '').slice(0, 8)}-${person.input ?? 'x'}-${person.index ?? index}`,
                );
                this.applySAMPose(body, person);
                if (person.label) body.label = person.label;
                bodies.push({ body, person, index });
            }
            const positions = (layout === 'camera' ? this.cameraLayout(people) : null) ?? this.sideBySideLayout(people.length);
            bodies.forEach(({ body }, index) => {
                const position = positions[index];
                body.rootControl.position.set(position.x, 0, position.z);
                body.rootControl.updateMatrixWorld(true);
            });
            this.updateAllMarkers();
            if (bodies.length) {
                this.activateBody(bodies[0].body);
                this.selectObject(bodies[0].body.rootControl);
            }
            this.setLoading(false);
            this.emit('imported', { positions });
            this.emit('structure');
            this.emit('settings');
            this.emit('contacts');
            this.emit('size');
            this.emit('selection');
            this.emit('render');
            this.commit();
            this.record();
            const renderWidget = this.widget('render_data');
            if (renderWidget) renderWidget.value = '';
            this.setStatus(`Loaded ${people.length} pose${people.length === 1 ? '' : 's'}. Queue the workflow to render images.`);
            return true;
        } catch (error) {
            this.setLoading(false);
            try {
                await this.load(previous);
            } catch {
                const poseWidget = this.widget('pose_data');
                if (poseWidget) poseWidget.value = previousPose;
            }
            throw error;
        }
    }

    renderScene(renderer, { includeHelpers = true, aspect = null, camera = this.camera } = {}) {
        const targetCamera = camera ?? this.camera;
        const targetAspect = Number.isFinite(aspect) && aspect > 0
            ? aspect
            : (targetCamera === this.camera ? this.outputAspect() : targetCamera.aspect);
        if (Number.isFinite(targetAspect) && targetAspect > 0 && targetCamera.aspect !== targetAspect) {
            targetCamera.aspect = targetAspect;
            targetCamera.updateProjectionMatrix();
        }
        const width = Number(this.widget('width')?.value) || 768;
        const height = Number(this.widget('height')?.value) || 1024;
        if (includeHelpers) {
            this.bodyOutlines.render(renderer, this.scene, targetCamera, this.bodies, width, height, this.outlineEnabled);
            return;
        }
        const hidden = [];
        const hide = object => {
            if (!object) return;
            hidden.push([object, object.visible]);
            object.visible = false;
        };
        for (const body of this.bodies) {
            hide(body.markers);
            hide(body.handles);
            hide(body.poleLinks);
            hide(body.rootMarker);
        }
        for (const helper of this.editorHelpers) hide(helper);
        try {
            this.bodyOutlines.render(renderer, this.scene, targetCamera, this.bodies, width, height, this.outlineEnabled);
        } finally {
            for (const [object, visible] of hidden) object.visible = visible;
        }
    }

    capture() {
        if (this.loading) throw Error('Wait for the pose body to finish loading.');
        const renderer = this.captureRenderer;
        if (!renderer) throw Error('The 3D preview renderer is not ready.');
        this.syncCameraAspect();
        for (const body of this.bodies) body.shape.assertRenderable();
        this.updateAllMarkers();
        this.commit();
        const width = Number(this.widget('width')?.value) || 768;
        const height = Number(this.widget('height')?.value) || 1024;
        const visible = [...new Set([
            ...this.bodies.flatMap(body => [body.markers, body.handles, body.poleLinks, body.rootMarker]),
            this.grid,
            ...this.editorHelpers,
        ])];
        const saved = visible.map(object => object.visible);
        const size = renderer.getSize(new T.Vector2()), pixel = renderer.getPixelRatio();
        try {
            visible.forEach(object => {
                object.visible = false;
            });
            renderer.setPixelRatio(1);
            renderer.setSize(width, height, false);
            this.bodyOutlines.render(renderer, this.scene, this.camera, this.bodies, width, height, this.outlineEnabled);
            const png = renderer.domElement.toDataURL('image/png');
            const maps = this.renderPasses.capture(renderer, this.scene, this.camera, this.bodies.map(body => body.bodyRoot));
            const region_painter = this.captureRegionPainter();
            this.widget('render_data').value = JSON.stringify({ version: 1, render: png, ...maps, region_painter });
            return png;
        } finally {
            visible.forEach((object, index) => {
                object.visible = saved[index];
            });
            renderer.setPixelRatio(pixel);
            renderer.setSize(size.x, size.y, false);
            this.emit('render');
        }
    }

    regionSourceId() {
        this.node.properties ??= {};
        this.node.properties.pose_region_source_id ??= crypto.randomUUID();
        return this.node.properties.pose_region_source_id;
    }

    captureRegionPainter() {
        if (this.loading || this.disposed) throw Error('Wait for the pose body to finish loading.');
        const renderer = this.captureRenderer;
        if (!renderer) throw Error('The 3D preview renderer is not ready.');
        this.syncCameraAspect();
        for (const body of this.bodies) body.shape.assertRenderable();
        this.updateAllMarkers();
        const width = Number(this.widget('width')?.value) || 768;
        const height = Number(this.widget('height')?.value) || 1024;
        const objects = [...new Set([
            ...this.bodies.flatMap(body => [body.markers, body.handles, body.poleLinks, body.rootMarker]),
            this.grid,
            ...this.editorHelpers,
        ])];
        const visible = objects.map(object => object.visible);
        try {
            objects.forEach(object => {
                object.visible = false;
            });
            return this.renderPasses.captureBodyIds(renderer, this.scene, this.camera, this.bodies, width, height, this.regionSourceId());
        } finally {
            objects.forEach((object, index) => {
                object.visible = visible[index];
            });
        }
    }

    dispose() {
        if (this.disposed) return;
        this.disposed = true;
        try {
            this.clearBodies();
        } catch (error) {
            console.error('[Min-Core] Failed to clean up the 3D scene.', error);
        }
        try {
            this.renderPasses.dispose();
        } catch {
            // ignore
        }
        try {
            this.bodyOutlines.dispose();
        } catch {
            // ignore
        }
        this.scene.traverse(object => {
            object.geometry?.dispose?.();
            const material = object.material;
            if (Array.isArray(material)) material.forEach(item => item?.dispose?.());
            else material?.dispose?.();
        });
        this.editorHelpers.clear();
        this._listeners.clear();
    }
}
