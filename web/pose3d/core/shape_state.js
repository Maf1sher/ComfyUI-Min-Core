// MHR identity shape editing state, independent from any DOM/editor view.
const SHAPE_SCHEMA = 'MHR.identity45.v1';
let basisPromise;

export function validMHRShape(shape) {
    return shape?.schema === SHAPE_SCHEMA &&
        Array.isArray(shape.coefficients) &&
        shape.coefficients.length === 45 &&
        shape.coefficients.every(value => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 64);
}

export async function loadMHRShapeBasis() {
    if (!basisPromise) basisPromise = (async () => {
        const response = await fetch(new URL('../vendor/pose3d/mhr_identity45.bin.gz', import.meta.url));
        if (!response.ok) throw Error(`Shape data: HTTP ${response.status}`);
        const stream = new Blob([await response.arrayBuffer()]).stream().pipeThrough(new DecompressionStream('gzip'));
        const bytes = await new Response(stream).arrayBuffer();
        if (bytes.byteLength !== 45 * 18439 * 3 * 4) throw Error('Invalid MHR identity basis size.');
        const data = new Float32Array(bytes);
        if (!data.every(Number.isFinite)) throw Error('Invalid MHR identity basis values.');
        return data;
    })();
    try {
        return await basisPromise;
    } catch (error) {
        basisPromise = undefined;
        throw error;
    }
}

export class PoseShapeState {
    constructor(onChange, onFinish) {
        this.onChange = onChange;
        this.onFinish = onFinish;
        this.listeners = new Set();
        this.mesh = null;
        this.modelKind = undefined;
        this.basis = null;
        this.error = null;
        this.base = null;
        this.defaults = undefined;
        this.values = [];
        this.enabled = false;
    }

    subscribe(listener) {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    notify(exclude) {
        for (const listener of [...this.listeners]) {
            try {
                listener(exclude);
            } catch (error) {
                console.error('[Min-Core] Pose shape panel sync failed.', error);
            }
        }
    }

    bind(mesh, data, basis, error) {
        this.mesh = mesh;
        this.modelKind = data?.kind;
        this.basis = basis;
        this.error = error;
        this.defaults = data?.shape?.coefficients?.slice();
        this.values = this.defaults?.slice();
        this.base = mesh ? Float32Array.from(mesh.geometry.attributes.position.array) : null;
        this.enabled = data?.kind === 'MHR' && validMHRShape(data.shape) && !!basis && this.base?.length === 18439 * 3;
        this.notify();
    }

    setOne(index, value, finish = false, exclude) {
        if (!this.enabled || !Number.isFinite(value)) return;
        const limit = Math.max(3, Math.ceil(Math.abs(this.values[index])));
        const values = this.values.slice();
        values[index] = Math.max(-limit, Math.min(limit, value));
        this.setValues(values, finish, exclude);
    }

    setValues(values, finish = false, exclude) {
        const shape = { schema: SHAPE_SCHEMA, coefficients: Array.from(values) };
        if (!this.enabled || !validMHRShape(shape)) return false;
        this.values = shape.coefficients;
        this.apply();
        this.notify(exclude);
        this.onChange?.();
        if (finish) this.finish();
        return true;
    }

    apply() {
        if (!this.enabled) return;
        const position = this.mesh.geometry.attributes.position;
        const output = position.array;
        const stride = output.length;
        // Rebuild from an immutable baseline: no cumulative drift through undo,
        // repeated slider edits, reloads or simultaneous head/hand changes.
        output.set(this.base);
        for (let component = 0; component < 45; component++) {
            const delta = this.values[component] - this.defaults[component];
            if (Math.abs(delta) < 1e-9) continue;
            const offset = component * stride;
            for (let i = 0; i < stride; i++) output[i] += this.basis[offset + i] * delta;
        }
        position.needsUpdate = true;
        this.mesh.geometry.computeVertexNormals();
        this.mesh.geometry.computeBoundingSphere();
    }

    finish() {
        if (this.enabled) this.onFinish?.();
    }

    snapshot() {
        const shape = { schema: SHAPE_SCHEMA, coefficients: this.values?.slice() };
        return this.modelKind === 'MHR' && validMHRShape(shape) ? shape : undefined;
    }

    restore(shape) {
        if (this.modelKind !== 'MHR' || !this.defaults) return;
        if (shape && !validMHRShape(shape)) return;
        this.values = shape?.coefficients.slice() ?? this.defaults.slice();
        this.apply();
        this.notify();
    }

    assertRenderable() {
        // A missing/failed local basis must not erase a saved shape or silently
        // render the unchanged template as though the edited shape were applied.
        if (this.modelKind === 'MHR' && !this.enabled &&
            this.values?.some((value, index) => Math.abs(value - this.defaults[index]) > 1e-7)) {
            throw Error('MHR shape data is unavailable. Reload the editor before rendering the saved shape.');
        }
    }
}
