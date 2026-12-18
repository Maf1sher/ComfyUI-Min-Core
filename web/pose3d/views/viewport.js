// Three.js viewport: renderer sizing, orbit camera, on-demand rendering.
// The preview viewport drives the node's output camera; the editor viewport
// owns a transient local camera for pose-inspection navigation only.
import * as T from '../vendor/three/three.module.min.js';
import { OrbitControls } from '../vendor/three/OrbitControls.js';

export class Pose3DViewport {
    constructor({ host, core, mode = 'preview', preserveDrawingBuffer = false, onViewChange = null }) {
        this.host = host;
        this.core = core;
        this.mode = mode;
        this.onViewChange = onViewChange;
        this.viewAspect = 1;
        this.disposed = false;
        this.dirty = false;
        this._frame = 0;
        this.unsubscribes = [];

        if (mode === 'editor') {
            const source = core.camera;
            this.camera = new T.PerspectiveCamera(source.fov, 1, source.near, source.far);
            this.camera.position.copy(source.position);
            this.cameraTarget = core.cameraTarget.clone();
        } else {
            this.camera = core.camera;
            this.cameraTarget = core.cameraTarget;
        }

        this.renderer = new T.WebGLRenderer({ antialias: true, preserveDrawingBuffer, alpha: true });
        this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        this.renderer.shadowMap.enabled = true;
        this.renderer.shadowMap.type = T.PCFSoftShadowMap;
        this.renderer.outputColorSpace = T.SRGBColorSpace;
        this.renderer.toneMapping = T.ACESFilmicToneMapping;
        const canvas = this.renderer.domElement;
        canvas.className = `mcore-p3d-canvas ${mode === 'editor' ? 'mcore-p3d-editor-canvas' : 'mcore-p3d-preview-canvas'}`;
        canvas.style.cssText = 'display:block;flex:0 0 auto;margin:auto';
        host.append(canvas);

        this.orbit = new OrbitControls(this.camera, canvas);
        this.orbit.target = this.cameraTarget;
        this.orbit.enableDamping = false;
        this.orbit.mouseButtons.LEFT = T.MOUSE.ROTATE;
        this.orbit.mouseButtons.MIDDLE = -1;
        this.orbit.update();

        this.onOrbitChange = () => {
            if (this.mode === 'editor') {
                this.invalidate();
                this.onViewChange?.();
                return;
            }
            this.core.markCameraDirty();
            this.core.emit('camera');
            this.core.emit('render');
        };
        this.onOrbitEnd = () => {
            if (this.mode !== 'editor') this.core.flushCameraCommit();
        };
        this.orbit.addEventListener('change', this.onOrbitChange);
        this.orbit.addEventListener('end', this.onOrbitEnd);

        this.resizeObserver = new ResizeObserver(() => this.resize());
        this.resizeObserver.observe(host);
        this.unsubscribes.push(core.on('render', () => this.invalidate()));
        this.unsubscribes.push(core.on('size', () => this.resize()));
        this.resize();
    }

    resize() {
        if (this.disposed) return;
        const availableW = this.host.clientWidth;
        const availableH = this.host.clientHeight;
        // Hidden/collapsed or not-yet-mounted containers have no display area.
        // ResizeObserver will fit them once visible; output resolution never
        // comes from the DOM size, including captures made while hidden.
        if (!availableW || !availableH) return;
        if (this.mode === 'editor') {
            // The editor workspace fills its host without matching the node
            // output aspect; width/height framing is only for the node preview.
            this.viewAspect = availableW / availableH;
            this.setViewAspect(this.viewAspect);
            this.renderer.setSize(availableW, availableH, false);
            this.invalidate();
            return;
        }
        this.core.syncCameraAspect();
        const width = Number(this.core.widget('width')?.value) || 768;
        const height = Number(this.core.widget('height')?.value) || 1024;
        this.viewAspect = width / height;
        const fit = Math.min(availableW / width, availableH / height);
        this.renderer.setSize(Math.max(1, Math.floor(width * fit)), Math.max(1, Math.floor(height * fit)));
        this.setViewAspect(this.viewAspect);
        this.invalidate();
    }

    setViewAspect(aspect) {
        if (this.disposed || !Number.isFinite(aspect) || aspect <= 0) return;
        if (this.camera.aspect !== aspect) {
            this.camera.aspect = aspect;
            this.camera.updateProjectionMatrix();
        }
    }

    applyViewAspect() {
        if (this.disposed) return;
        this.setViewAspect(this.viewAspect);
    }

    fitToPositions(positions) {
        if (this.disposed || this.mode !== 'editor' || !Array.isArray(positions) || !positions.length) return;
        const aspect = this.viewAspect > 0 ? this.viewAspect : (this.camera.aspect || 1);
        const fovDeg = Number.isFinite(this.camera.fov) ? this.camera.fov : 36;
        const fov = fovDeg * (Math.PI / 180);
        const maxX = Math.max(0.8, ...positions.map(position => Math.abs(Number(position?.x) || 0)));
        const maxZ = Math.max(0, ...positions.map(position => Math.abs(Number(position?.z) || 0)));
        const distance = Math.max(4.6, maxX / Math.max(0.15, Math.tan(fov / 2) * aspect) + 1.0, maxZ + 2.0);
        this.camera.position.set(0, 1.2, distance);
        this.cameraTarget.set(0, 0.95, 0);
        this.orbit.update();
        this.onViewChange?.();
        this.invalidate();
    }

    invalidate() {
        if (this.disposed) return;
        this.dirty = true;
        if (this._frame) return;
        this._frame = requestAnimationFrame(() => {
            this._frame = 0;
            if (this.disposed || !this.dirty) return;
            this.dirty = false;
            this.renderNow();
        });
    }

    renderNow() {
        if (this.disposed) return;
        if (this.mode === 'editor') {
            this.core.updateHandleScales?.(this.camera, this.renderer.domElement.clientHeight);
        }
        this.core.renderScene(this.renderer, {
            includeHelpers: this.mode === 'editor',
            aspect: this.viewAspect,
            camera: this.camera,
        });
    }

    frameAt(point, radius = 1) {
        if (this.disposed || this.mode !== 'editor' || !point) return;
        const target = point.isVector3 ? point : new T.Vector3(point.x, point.y, point.z);
        const current = this.camera.position.clone().sub(this.cameraTarget);
        const direction = current.lengthSq() > 1e-8 ? current.normalize() : new T.Vector3(0, 0, 1);
        const fov = T.MathUtils.degToRad(this.camera.fov || 36);
        const aspect = this.viewAspect > 0 ? this.viewAspect : 1;
        const distance = Math.max(1.2, radius / Math.max(.15, Math.tan(fov * .5) * Math.min(1, aspect)) * 1.35);
        this.cameraTarget.copy(target);
        this.camera.position.copy(target).addScaledVector(direction, distance);
        this.orbit.update();
        this.onViewChange?.();
        this.invalidate();
    }

    dispose() {
        if (this.disposed) return;
        this.disposed = true;
        if (this._frame) {
            cancelAnimationFrame(this._frame);
            this._frame = 0;
        }
        for (const unsubscribe of this.unsubscribes.splice(0)) {
            try {
                unsubscribe();
            } catch {
                // ignore
            }
        }
        try {
            if (this.mode !== 'editor') this.core.flushCameraCommit();
        } catch {
            // ignore
        }
        try {
            this.orbit.removeEventListener('change', this.onOrbitChange);
            this.orbit.removeEventListener('end', this.onOrbitEnd);
            this.orbit.dispose();
        } catch {
            // ignore
        }
        try {
            this.resizeObserver.disconnect();
        } catch {
            // ignore
        }
        try {
            this.renderer.dispose();
            this.renderer.forceContextLoss?.();
        } catch {
            // ignore
        }
        this.renderer.domElement.remove();
        this.dirty = false;
    }
}
