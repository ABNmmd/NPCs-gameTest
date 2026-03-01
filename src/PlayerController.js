/**
 * PlayerController - Manages the player character mesh, movement, camera, and interactions.
 * All parameters are driven by JSON config.
 */
export class PlayerController {
    constructor(scene, configManager, worldManager) {
        this.scene = scene;
        this.configManager = configManager;
        this.worldManager = worldManager;

        this.rootNode = null;       // TransformNode root for the player
        this.bodyMesh = null;
        this.headMesh = null;
        this.camera = null;

        // Runtime state
        this.velocityY = 0;
        this.isGrounded = true;
        this.isRunning = false;
        this.stats = {};

        // Input state
        this.keys = { w: false, a: false, s: false, d: false, space: false, shift: false, e: false };
        this._keyDownHandler = null;
        this._keyUpHandler = null;
    }

    /** Initialize the player from config */
    initialize() {
        const cfg = this.configManager.get('player');
        this.stats = { ...cfg.stats };
        this._createMesh(cfg);
        this._setupCamera(cfg.camera);
        this._setupInput();
        this._spawnAtPoint(cfg.spawnPoint || 'default');
        console.log('[PlayerController] Player initialized:', cfg.name);
    }

    /** Update player each frame */
    update(deltaTime) {
        this._handleMovement(deltaTime);
        this._applyGravity(deltaTime);
        this._clampToBoundaries();
    }

    /** Get player position as array */
    getPosition() {
        const p = this.rootNode.position;
        return [p.x, p.y, p.z];
    }

    /** Get player rotation as array */
    getRotation() {
        const r = this.rootNode.rotation;
        return [r.x, r.y, r.z];
    }

    /** Teleport player to position */
    teleport(position) {
        this.rootNode.position = new BABYLON.Vector3(position[0], position[1], position[2]);
    }

    /** Update player stats at runtime */
    updateStats(patch) {
        Object.assign(this.stats, patch);
    }

    /** Serialize player state for AI */
    serialize() {
        return {
            id: this.configManager.get('player').id,
            name: this.configManager.get('player').name,
            position: this.getPosition(),
            rotation: this.getRotation(),
            stats: { ...this.stats },
            isRunning: this.isRunning,
            isGrounded: this.isGrounded
        };
    }

    /** Get the root node for external reference */
    getMesh() {
        return this.rootNode;
    }

    /** Clean up */
    dispose() {
        if (this._keyDownHandler) window.removeEventListener('keydown', this._keyDownHandler);
        if (this._keyUpHandler) window.removeEventListener('keyup', this._keyUpHandler);
        if (this.rootNode) this.rootNode.dispose();
    }

    // -------- Internal --------

    _createMesh(cfg) {
        const app = cfg.appearance;
        this.rootNode = new BABYLON.TransformNode('player_root', this.scene);

        // Body
        this.bodyMesh = BABYLON.MeshBuilder.CreateCylinder('player_body', {
            height: app.bodyHeight,
            diameter: app.bodyWidth,
            tessellation: 12
        }, this.scene);
        this.bodyMesh.position.y = app.bodyHeight / 2;
        this.bodyMesh.parent = this.rootNode;

        // Head
        this.headMesh = BABYLON.MeshBuilder.CreateSphere('player_head', {
            diameter: app.headDiameter,
            segments: 10
        }, this.scene);
        this.headMesh.position.y = app.bodyHeight + app.headDiameter * 0.35;
        this.headMesh.parent = this.rootNode;

        // Material
        const mat = new BABYLON.StandardMaterial('player_mat', this.scene);
        const dc = app.material.diffuseColor;
        mat.diffuseColor = new BABYLON.Color3(dc[0], dc[1], dc[2]);
        if (app.material.specularColor) {
            const sc = app.material.specularColor;
            mat.specularColor = new BABYLON.Color3(sc[0], sc[1], sc[2]);
        }
        this.bodyMesh.material = mat;
        this.headMesh.material = mat;

        // Add shadow casting
        if (this.worldManager.shadowGenerator) {
            this.worldManager.shadowGenerator.addShadowCaster(this.bodyMesh);
            this.worldManager.shadowGenerator.addShadowCaster(this.headMesh);
        }
    }

    _setupCamera(camCfg) {
        this.camera = new BABYLON.ArcRotateCamera(
            'playerCamera',
            camCfg.alpha != null ? camCfg.alpha : -Math.PI / 2,
            camCfg.beta != null ? camCfg.beta : 1.2,
            camCfg.radius || 12,
            this.rootNode.position.clone(),
            this.scene
        );
        this.camera.lowerRadiusLimit = camCfg.lowerRadiusLimit || 3;
        this.camera.upperRadiusLimit = camCfg.upperRadiusLimit || 25;
        this.camera.lowerBetaLimit = camCfg.lowerBetaLimit || 0.3;
        this.camera.upperBetaLimit = camCfg.upperBetaLimit || 1.5;
        this.camera.angularSensibilityX = camCfg.angularSensibility || 1500;
        this.camera.angularSensibilityY = camCfg.angularSensibility || 1500;
        this.camera.wheelPrecision = camCfg.wheelPrecision || 15;

        const canvas = this.scene.getEngine().getRenderingCanvas();
        this.camera.attachControl(canvas, true);

        this._cameraHeightOffset = camCfg.heightOffset || 1.5;
    }

    _setupInput() {
        this._keyDownHandler = (e) => {
            const key = e.key.toLowerCase();
            if (key in this.keys) this.keys[key] = true;
            if (key === ' ') this.keys.space = true;
            if (e.key === 'Shift') this.keys.shift = true;
        };
        this._keyUpHandler = (e) => {
            const key = e.key.toLowerCase();
            if (key in this.keys) this.keys[key] = false;
            if (key === ' ') this.keys.space = false;
            if (e.key === 'Shift') this.keys.shift = false;
        };
        window.addEventListener('keydown', this._keyDownHandler);
        window.addEventListener('keyup', this._keyUpHandler);
    }

    _handleMovement(dt) {
        const cfg = this.configManager.get('player').movement;
        this.isRunning = this.keys.shift;
        const speed = this.isRunning ? cfg.runSpeed : cfg.walkSpeed;

        // Get camera forward/right projected onto XZ plane
        const camDir = this.camera.getForwardRay().direction;
        const forward = new BABYLON.Vector3(camDir.x, 0, camDir.z).normalize();
        const right = BABYLON.Vector3.Cross(BABYLON.Axis.Y, forward).normalize();

        let moveDir = BABYLON.Vector3.Zero();
        if (this.keys.w) moveDir.addInPlace(forward);
        if (this.keys.s) moveDir.addInPlace(forward.scale(-1));
        if (this.keys.a) moveDir.addInPlace(right.scale(-1));
        if (this.keys.d) moveDir.addInPlace(right);

        if (moveDir.length() > 0.01) {
            moveDir.normalize();
            const displacement = moveDir.scale(speed * dt);
            this.rootNode.position.addInPlace(displacement);

            // Smoothly rotate player to face movement direction
            const targetAngle = Math.atan2(moveDir.x, moveDir.z);
            let currentAngle = this.rootNode.rotation.y;
            let diff = targetAngle - currentAngle;
            // Normalize angle difference
            while (diff > Math.PI) diff -= Math.PI * 2;
            while (diff < -Math.PI) diff += Math.PI * 2;
            this.rootNode.rotation.y += diff * Math.min(1, cfg.rotationSmoothing * dt);
        }

        // Jump
        if (this.keys.space && this.isGrounded) {
            this.velocityY = cfg.jumpForce;
            this.isGrounded = false;
        }

        // Update camera target
        this.camera.target.copyFrom(this.rootNode.position.add(
            new BABYLON.Vector3(0, this._cameraHeightOffset, 0)
        ));
    }

    _applyGravity(dt) {
        const cfg = this.configManager.get('player').movement;
        const gravity = cfg.gravity || -20;

        if (!this.isGrounded) {
            this.velocityY += gravity * dt;
            this.rootNode.position.y += this.velocityY * dt;
        }

        // Ground check
        const groundY = this.worldManager.getGroundHeight(
            this.rootNode.position.x,
            this.rootNode.position.z
        );
        if (this.rootNode.position.y <= groundY) {
            this.rootNode.position.y = groundY;
            this.velocityY = 0;
            this.isGrounded = true;
        }
    }

    _clampToBoundaries() {
        const bounds = this.worldManager.getBoundaries();
        const pos = this.rootNode.position;
        pos.x = Math.max(bounds.minX, Math.min(bounds.maxX, pos.x));
        pos.z = Math.max(bounds.minZ, Math.min(bounds.maxZ, pos.z));
    }

    _spawnAtPoint(name) {
        const pos = this.worldManager.getSpawnPoint(name);
        this.rootNode.position.copyFrom(pos);
    }
}
