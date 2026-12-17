// Shared Three.js viewport: renderer sizing, orbit camera, on-demand rendering.
import * as T from '../vendor/three/three.module.min.js';
import { OrbitControls } from '../vendor/three/OrbitControls.js';

export class Pose3DViewport {
    constructor({ host, core, mode = 'preview', preserveDrawingBuffer = false }) {
        this.host = host;
        this.core = core;
        this.mode = mode;
        this.viewAspect = 1;
        this.disposed = false;
        this.dirty = false;
        this._frame = 0;
        this.unsubscribes = [];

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

        this.orbit = new OrbitControls(core.camera, canvas);
        this.orbit.target = core.cameraTarget;
        this.orbit.enableDamping = false;
        this.orbit.mouseButtons.LEFT = T.MOUSE.ROTATE;
        this.orbit.mouseButtons.MIDDLE = -1;
        this.orbit.update();

        this.onOrbitChange = () => {
            this.core.markCameraDirty();
            this.core.emit('camera');
            this.core.emit('render');
        };
        this.onOrbitEnd = () => {
            this.core.flushCameraCommit();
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
        this.invalidate();
    }

    applyViewAspect() {
        if (this.disposed) return;
        this.core.setCameraAspect(this.viewAspect);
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
        this.core.renderScene(this.renderer, { includeHelpers: this.mode === 'editor', aspect: this.viewAspect });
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
            this.core.flushCameraCommit();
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
