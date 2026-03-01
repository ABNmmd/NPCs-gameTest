/**
 * WorldManager - Builds and manages the 3D world from JSON configuration.
 * Handles terrain, lighting, fog, skybox, and all world objects.
 */
export class WorldManager {
    constructor(scene, configManager) {
        this.scene = scene;
        this.configManager = configManager;
        this.ground = null;
        this.lights = {};
        this.shadowGenerator = null;
        this.worldObjects = new Map(); // id -> { mesh, config }
    }

    /** Build the entire world from config */
    build() {
        const cfg = this.configManager.get('world');
        this._buildSky(cfg.sky);
        this._buildFog(cfg.fog);
        this._buildTerrain(cfg.terrain);
        this._buildLighting(cfg.lighting);
        this._buildObjects(cfg.objects || []);
        console.log('[WorldManager] World built:', cfg.name);
    }

    /** Dynamically add a world object at runtime */
    addObject(objConfig) {
        if (this.worldObjects.has(objConfig.id)) {
            console.warn(`[WorldManager] Object '${objConfig.id}' already exists. Removing old one.`);
            this.removeObject(objConfig.id);
        }
        const mesh = this._createObject(objConfig);
        if (mesh) {
            this.worldObjects.set(objConfig.id, { mesh, config: objConfig });
            if (this.shadowGenerator) {
                this._addShadowsRecursive(mesh);
            }
        }
        return mesh;
    }

    /** Remove a world object by id */
    removeObject(id) {
        const entry = this.worldObjects.get(id);
        if (entry) {
            entry.mesh.dispose();
            this.worldObjects.delete(id);
            return true;
        }
        return false;
    }

    /** Update world properties at runtime (lighting, fog, etc.) */
    updateWorld(patch) {
        if (patch.lighting) this._buildLighting(patch.lighting);
        if (patch.fog) this._buildFog(patch.fog);
        if (patch.sky) this._buildSky(patch.sky);
    }

    /** Get spawn point position by name */
    getSpawnPoint(name) {
        const cfg = this.configManager.get('world');
        const sp = cfg.spawnPoints[name] || cfg.spawnPoints['default'] || [0, 0, 0];
        return new BABYLON.Vector3(sp[0], sp[1], sp[2]);
    }

    /** Get boundaries */
    getBoundaries() {
        const cfg = this.configManager.get('world');
        return cfg.boundaries || { minX: -95, maxX: 95, minZ: -95, maxZ: 95 };
    }

    /** Get ground height at position (for flat terrain, always 0) */
    getGroundHeight(x, z) {
        if (this.ground) {
            return this.ground.getHeightAtCoordinates(x, z) || 0;
        }
        return 0;
    }

    /** Serialize current world objects to JSON */
    serializeObjects() {
        const result = [];
        for (const [id, entry] of this.worldObjects) {
            const pos = entry.mesh.position || entry.mesh.getAbsolutePosition();
            result.push({
                id,
                type: entry.config.type,
                position: [pos.x, pos.y, pos.z]
            });
        }
        return result;
    }

    // -------- Internal --------

    _buildSky(cfg) {
        if (!cfg) return;
        const c = cfg.clearColor;
        this.scene.clearColor = new BABYLON.Color4(c[0], c[1], c[2], c[3] != null ? c[3] : 1);
    }

    _buildFog(cfg) {
        if (!cfg || !cfg.enabled) {
            this.scene.fogEnabled = false;
            return;
        }
        this.scene.fogEnabled = true;
        const c = cfg.color;
        this.scene.fogColor = new BABYLON.Color3(c[0], c[1], c[2]);
        if (cfg.mode === 'exp2') {
            this.scene.fogMode = BABYLON.Scene.FOGMODE_EXP2;
            this.scene.fogDensity = cfg.density || 0.003;
        } else if (cfg.mode === 'exp') {
            this.scene.fogMode = BABYLON.Scene.FOGMODE_EXP;
            this.scene.fogDensity = cfg.density || 0.003;
        } else {
            this.scene.fogMode = BABYLON.Scene.FOGMODE_LINEAR;
            this.scene.fogStart = cfg.start || 50;
            this.scene.fogEnd = cfg.end || 200;
        }
    }

    _buildTerrain(cfg) {
        if (this.ground) this.ground.dispose();

        this.ground = BABYLON.MeshBuilder.CreateGround('ground', {
            width: cfg.width || 200,
            height: cfg.depth || 200,
            subdivisions: cfg.subdivisions || 32
        }, this.scene);

        const mat = new BABYLON.StandardMaterial('groundMat', this.scene);
        const dc = cfg.material.diffuseColor;
        mat.diffuseColor = new BABYLON.Color3(dc[0], dc[1], dc[2]);
        if (cfg.material.specularColor) {
            const sc = cfg.material.specularColor;
            mat.specularColor = new BABYLON.Color3(sc[0], sc[1], sc[2]);
        }
        mat.specularPower = cfg.material.specularPower || 64;

        // Create a procedural grass-like texture on the ground
        const texSize = 512;
        const dynTex = new BABYLON.DynamicTexture('groundTex', texSize, this.scene, false);
        const ctx = dynTex.getContext();
        // Base color
        ctx.fillStyle = `rgb(${Math.round(dc[0]*255)}, ${Math.round(dc[1]*255)}, ${Math.round(dc[2]*255)})`;
        ctx.fillRect(0, 0, texSize, texSize);
        // Add noise dots for grass-like look
        for (let i = 0; i < 8000; i++) {
            const x = Math.random() * texSize;
            const y = Math.random() * texSize;
            const shade = 0.8 + Math.random() * 0.4;
            const r = Math.round(dc[0] * 255 * shade);
            const g = Math.round(dc[1] * 255 * shade);
            const b = Math.round(dc[2] * 255 * shade);
            ctx.fillStyle = `rgb(${r}, ${g}, ${b})`;
            ctx.fillRect(x, y, 2, 2);
        }
        // Subtle grid lines
        ctx.strokeStyle = 'rgba(0,0,0,0.06)';
        ctx.lineWidth = 1;
        const step = texSize / 20;
        for (let i = 0; i <= texSize; i += step) {
            ctx.beginPath(); ctx.moveTo(i, 0); ctx.lineTo(i, texSize); ctx.stroke();
            ctx.beginPath(); ctx.moveTo(0, i); ctx.lineTo(texSize, i); ctx.stroke();
        }
        dynTex.update();
        mat.diffuseTexture = dynTex;
        mat.diffuseTexture.uScale = 10;
        mat.diffuseTexture.vScale = 10;

        this.ground.material = mat;
        this.ground.receiveShadows = true;
    }

    _buildLighting(cfg) {
        // Ambient / hemispheric light
        if (cfg.ambient) {
            if (this.lights.ambient) this.lights.ambient.dispose();
            const dir = cfg.ambient.direction || [0, 1, 0];
            const light = new BABYLON.HemisphericLight(
                'ambientLight',
                new BABYLON.Vector3(dir[0], dir[1], dir[2]),
                this.scene
            );
            light.intensity = cfg.ambient.intensity != null ? cfg.ambient.intensity : 0.5;
            if (cfg.ambient.color) {
                const c = cfg.ambient.color;
                light.diffuse = new BABYLON.Color3(c[0], c[1], c[2]);
            }
            if (cfg.ambient.groundColor) {
                const gc = cfg.ambient.groundColor;
                light.groundColor = new BABYLON.Color3(gc[0], gc[1], gc[2]);
            }
            this.lights.ambient = light;
        }

        // Directional light
        if (cfg.directional) {
            if (this.lights.directional) this.lights.directional.dispose();
            const dir = cfg.directional.direction || [-1, -3, -2];
            const light = new BABYLON.DirectionalLight(
                'dirLight',
                new BABYLON.Vector3(dir[0], dir[1], dir[2]),
                this.scene
            );
            light.intensity = cfg.directional.intensity != null ? cfg.directional.intensity : 0.7;
            if (cfg.directional.color) {
                const c = cfg.directional.color;
                light.diffuse = new BABYLON.Color3(c[0], c[1], c[2]);
            }
            light.position = new BABYLON.Vector3(20, 40, 20);
            this.lights.directional = light;

            // Shadows
            if (cfg.directional.shadows) {
                if (this.shadowGenerator) this.shadowGenerator.dispose();
                this.shadowGenerator = new BABYLON.ShadowGenerator(
                    cfg.directional.shadowMapSize || 2048,
                    light
                );
                this.shadowGenerator.useBlurExponentialShadowMap = true;
                this.shadowGenerator.blurKernel = 16;
                // Add existing world objects to shadow map
                for (const [, entry] of this.worldObjects) {
                    this._addShadowsRecursive(entry.mesh);
                }
            }
            this.lights.directional = light;
        }
    }

    _buildObjects(objects) {
        for (const obj of objects) {
            this.addObject(obj);
        }
    }

    _createObject(cfg) {
        let mesh;
        switch (cfg.type) {
            case 'box':
                mesh = this._createBox(cfg);
                break;
            case 'sphere':
                mesh = this._createSphere(cfg);
                break;
            case 'cylinder':
                mesh = this._createCylinder(cfg);
                break;
            case 'cone':
                mesh = this._createCone(cfg);
                break;
            case 'tree':
                mesh = this._createTree(cfg);
                break;
            case 'rock':
                mesh = this._createRock(cfg);
                break;
            case 'building':
                mesh = this._createBuilding(cfg);
                break;
            default:
                console.warn(`[WorldManager] Unknown object type: ${cfg.type}`);
                return null;
        }
        return mesh;
    }

    _createBox(cfg) {
        const mesh = BABYLON.MeshBuilder.CreateBox(cfg.id, {
            width: (cfg.scale && cfg.scale[0]) || 1,
            height: (cfg.scale && cfg.scale[1]) || 1,
            depth: (cfg.scale && cfg.scale[2]) || 1
        }, this.scene);
        this._applyTransform(mesh, cfg);
        this._applyMaterial(mesh, cfg);
        return mesh;
    }

    _createSphere(cfg) {
        const mesh = BABYLON.MeshBuilder.CreateSphere(cfg.id, {
            diameter: 1,
            segments: 12
        }, this.scene);
        this._applyTransform(mesh, cfg);
        this._applyMaterial(mesh, cfg);
        return mesh;
    }

    _createCylinder(cfg) {
        const mesh = BABYLON.MeshBuilder.CreateCylinder(cfg.id, {
            height: 1,
            diameter: 1,
            tessellation: 12
        }, this.scene);
        this._applyTransform(mesh, cfg);
        this._applyMaterial(mesh, cfg);
        return mesh;
    }

    _createCone(cfg) {
        const mesh = BABYLON.MeshBuilder.CreateCylinder(cfg.id, {
            height: 1,
            diameterTop: 0,
            diameterBottom: 1,
            tessellation: 12
        }, this.scene);
        this._applyTransform(mesh, cfg);
        this._applyMaterial(mesh, cfg);
        return mesh;
    }

    _createTree(cfg) {
        const root = new BABYLON.TransformNode(cfg.id, this.scene);

        // Randomize slightly for natural look
        const heightVar = 0.8 + Math.random() * 0.5;
        const leafVar = 0.85 + Math.random() * 0.4;

        // Trunk
        const trunk = BABYLON.MeshBuilder.CreateCylinder(cfg.id + '_trunk', {
            height: 3 * heightVar,
            diameter: 0.5,
            tessellation: 8
        }, this.scene);
        trunk.position.y = (3 * heightVar) / 2;
        trunk.parent = root;
        const trunkMat = new BABYLON.StandardMaterial(cfg.id + '_trunkMat', this.scene);
        trunkMat.diffuseColor = new BABYLON.Color3(0.45, 0.3, 0.15);
        trunkMat.specularColor = new BABYLON.Color3(0.05, 0.05, 0.05);
        trunk.material = trunkMat;

        // Leaves (sphere canopy)
        const leaves = BABYLON.MeshBuilder.CreateSphere(cfg.id + '_leaves', {
            diameter: 3.5 * leafVar,
            segments: 8
        }, this.scene);
        leaves.position.y = 3 * heightVar + 0.8;
        leaves.parent = root;
        const leafMat = new BABYLON.StandardMaterial(cfg.id + '_leafMat', this.scene);
        leafMat.diffuseColor = new BABYLON.Color3(
            0.15 + Math.random() * 0.15,
            0.45 + Math.random() * 0.2,
            0.1 + Math.random() * 0.1
        );
        leafMat.specularColor = new BABYLON.Color3(0.05, 0.05, 0.05);
        leaves.material = leafMat;

        // Shadows
        trunk.receiveShadows = true;
        leaves.receiveShadows = true;

        const pos = cfg.position || [0, 0, 0];
        root.position = new BABYLON.Vector3(pos[0], pos[1], pos[2]);
        if (cfg.scale) {
            root.scaling = new BABYLON.Vector3(cfg.scale[0], cfg.scale[1], cfg.scale[2]);
        }

        return root;
    }

    _createRock(cfg) {
        const mesh = BABYLON.MeshBuilder.CreateSphere(cfg.id, {
            diameter: 1.5,
            segments: 6
        }, this.scene);

        // Deform slightly for natural look
        const s = cfg.scale || [1, 1, 1];
        mesh.scaling = new BABYLON.Vector3(
            s[0] * (0.8 + Math.random() * 0.4),
            s[1] * (0.6 + Math.random() * 0.4),
            s[2] * (0.8 + Math.random() * 0.4)
        );

        const pos = cfg.position || [0, 0, 0];
        mesh.position = new BABYLON.Vector3(pos[0], pos[1] + mesh.scaling.y * 0.3, pos[2]);
        mesh.rotation.y = Math.random() * Math.PI * 2;

        const mat = new BABYLON.StandardMaterial(cfg.id + '_mat', this.scene);
        const shade = 0.4 + Math.random() * 0.2;
        mat.diffuseColor = new BABYLON.Color3(shade, shade * 0.95, shade * 0.9);
        mat.specularColor = new BABYLON.Color3(0.1, 0.1, 0.1);
        mesh.material = mat;
        mesh.receiveShadows = true;

        return mesh;
    }

    _createBuilding(cfg) {
        const root = new BABYLON.TransformNode(cfg.id, this.scene);

        const wallW = 5, wallH = 3.5, wallD = 4;

        // Walls
        const walls = BABYLON.MeshBuilder.CreateBox(cfg.id + '_walls', {
            width: wallW, height: wallH, depth: wallD
        }, this.scene);
        walls.position.y = wallH / 2;
        walls.parent = root;
        const wallMat = new BABYLON.StandardMaterial(cfg.id + '_wallMat', this.scene);
        const wc = (cfg.material && cfg.material.wallColor) || [0.85, 0.8, 0.7];
        wallMat.diffuseColor = new BABYLON.Color3(wc[0], wc[1], wc[2]);
        wallMat.specularColor = new BABYLON.Color3(0.1, 0.1, 0.1);
        walls.material = wallMat;

        // Roof
        const roof = BABYLON.MeshBuilder.CreateCylinder(cfg.id + '_roof', {
            height: wallD + 0.4,
            diameter: wallW + 1.2,
            tessellation: 4
        }, this.scene);
        roof.position.y = wallH + 0.8;
        roof.rotation.y = Math.PI / 4;
        roof.rotation.x = Math.PI / 2;
        roof.scaling.y = 0.5;
        roof.parent = root;
        const roofMat = new BABYLON.StandardMaterial(cfg.id + '_roofMat', this.scene);
        const rc = (cfg.material && cfg.material.roofColor) || [0.6, 0.25, 0.2];
        roofMat.diffuseColor = new BABYLON.Color3(rc[0], rc[1], rc[2]);
        roofMat.specularColor = new BABYLON.Color3(0.05, 0.05, 0.05);
        roof.material = roofMat;

        // Door (dark rectangle)
        const door = BABYLON.MeshBuilder.CreateBox(cfg.id + '_door', {
            width: 1, height: 2.2, depth: 0.1
        }, this.scene);
        door.position.y = 1.1;
        door.position.z = wallD / 2 + 0.05;
        door.parent = root;
        const doorMat = new BABYLON.StandardMaterial(cfg.id + '_doorMat', this.scene);
        doorMat.diffuseColor = new BABYLON.Color3(0.25, 0.15, 0.1);
        door.material = doorMat;

        walls.receiveShadows = true;
        roof.receiveShadows = true;

        const pos = cfg.position || [0, 0, 0];
        root.position = new BABYLON.Vector3(pos[0], pos[1], pos[2]);
        if (cfg.scale) {
            root.scaling = new BABYLON.Vector3(cfg.scale[0], cfg.scale[1], cfg.scale[2]);
        }

        return root;
    }

    _applyTransform(mesh, cfg) {
        if (cfg.position) {
            mesh.position = new BABYLON.Vector3(cfg.position[0], cfg.position[1], cfg.position[2]);
        }
        if (cfg.rotation) {
            mesh.rotation = new BABYLON.Vector3(cfg.rotation[0], cfg.rotation[1], cfg.rotation[2]);
        }
        if (cfg.scale) {
            mesh.scaling = new BABYLON.Vector3(cfg.scale[0], cfg.scale[1], cfg.scale[2]);
        }
    }

    _applyMaterial(mesh, cfg) {
        if (!cfg.material) return;
        const mat = new BABYLON.StandardMaterial(cfg.id + '_mat', this.scene);
        if (cfg.material.diffuseColor) {
            const dc = cfg.material.diffuseColor;
            mat.diffuseColor = new BABYLON.Color3(dc[0], dc[1], dc[2]);
        }
        if (cfg.material.specularColor) {
            const sc = cfg.material.specularColor;
            mat.specularColor = new BABYLON.Color3(sc[0], sc[1], sc[2]);
        }
        mesh.material = mat;
    }

    _addShadowsRecursive(node) {
        if (!this.shadowGenerator) return;
        if (node.getChildMeshes) {
            for (const child of node.getChildMeshes()) {
                this.shadowGenerator.addShadowCaster(child);
            }
        }
        if (node instanceof BABYLON.Mesh) {
            this.shadowGenerator.addShadowCaster(node);
        }
    }
}
