/**
 * Main entry point - bootstraps the game engine.
 */
import { GameEngine } from './GameEngine.js';

async function main() {
    const engine = new GameEngine();

    try {
        await engine.initialize('gameCanvas');
        engine.start();

        // Show controls hint
        const hint = document.getElementById('controlsHint');
        if (hint) {
            hint.style.display = 'block';
            setTimeout(() => {
                hint.style.opacity = '0';
                setTimeout(() => hint.style.display = 'none', 1000);
            }, 8000);
        }
    } catch (error) {
        console.error('[Game] Failed to initialize:', error);
        document.body.innerHTML = `
            <div style="color:white;padding:40px;font-family:monospace;">
                <h2>Failed to start game</h2>
                <p>${error.message}</p>
                <p>Make sure you're running this from a local HTTP server (e.g. <code>npx serve .</code>)</p>
            </div>
        `;
    }
}

main();
