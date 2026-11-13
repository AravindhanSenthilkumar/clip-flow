// @ts-check
const { spawn, execFileSync } = require('child_process');
const http = require('http');
const net = require('net');
const path = require('path');
const fs = require('fs');

/**
 * Checks whether a given TCP port is available on the specified host.
 * @param {number} port
 * @param {string} host
 * @returns {Promise<boolean>}
 */
function isPortAvailable(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => {
      resolve(false);
    });
    server.once('listening', () => {
      server.close(() => resolve(true));
    });
    server.listen(port, host);
  });
}

/**
 * Builds an augmented environment object with standard PATH directories.
 * Ensures GUI desktop launches on macOS/Linux can find Homebrew, MacPorts,
 * and standard system binaries (e.g. ffmpeg, ffprobe, python3).
 * @param {string} projectRoot
 * @param {Record<string, string>} [extraEnv]
 * @returns {NodeJS.ProcessEnv}
 */
function getAugmentedEnv(projectRoot, extraEnv = {}) {
  const currentPath = process.env.PATH || '';
  const delimiter = path.delimiter;
  const isWindows = process.platform === 'win32';

  const venvBin = isWindows
    ? path.join(projectRoot, '.venv', 'Scripts')
    : path.join(projectRoot, '.venv', 'bin');

  const candidateDirs = isWindows
    ? [venvBin]
    : [
        venvBin,
        '/opt/homebrew/bin',
        '/opt/homebrew/sbin',
        '/usr/local/bin',
        '/usr/local/sbin',
        '/usr/bin',
        '/bin',
        '/usr/sbin',
        '/sbin',
      ];

  const existingParts = currentPath.split(delimiter);
  const newParts = [];

  for (const dir of candidateDirs) {
    if (fs.existsSync(dir) && !existingParts.includes(dir)) {
      newParts.push(dir);
    }
  }

  const combinedPath = [...newParts, ...existingParts].join(delimiter);

  return {
    ...process.env,
    PATH: combinedPath,
    PYTHONUNBUFFERED: '1',
    ...extraEnv,
  };
}

/**
 * BackendManager handles the lifecycle of the FastAPI backend sidecar process.
 * - Detects and validates Python virtual environment
 * - Resolves port conflicts with dynamic fallback
 * - Augments PATH for media tools (ffmpeg, ffprobe)
 * - Spawns backend silently without user-visible terminal windows
 * - Monitors logs in a circular buffer for diagnostics
 * - Polls /api/health until ready
 * - Gracefully terminates child process tree on app exit
 * - Detects and reports unexpected crashes
 */
class BackendManager {
  /**
   * @param {object} options
   * @param {string} options.projectRoot - Absolute path to project root
   * @param {number} [options.port] - Preferred port (default: 8000)
   * @param {string} [options.host] - Host to bind (default: 127.0.0.1)
   * @param {(error: Error) => void} [options.onUnexpectedExit] - Crash callback
   */
  constructor(options) {
    this.projectRoot = options.projectRoot;
    this.preferredPort = options.port || 8000;
    this.port = this.preferredPort;
    this.host = options.host || '127.0.0.1';
    this.onUnexpectedExit = options.onUnexpectedExit || null;

    /** @type {import('child_process').ChildProcess | null} */
    this.process = null;
    this.isShuttingDown = false;
    this.logBuffer = [];
    this.maxLogs = 80;
    this.alreadyRunning = false;
  }

  /**
   * Locates the Python binary.
   * Priority:
   * 1. .venv in project root
   * 2. venv in project root
   * 3. System python3 / python
   * @returns {string}
   */
  resolvePythonPath() {
    const isWindows = process.platform === 'win32';
    const venvBin = isWindows ? ['Scripts', 'python.exe'] : ['bin', 'python'];

    const candidates = [
      path.join(this.projectRoot, '.venv', ...venvBin),
      path.join(this.projectRoot, 'venv', ...venvBin),
    ];

    for (const cand of candidates) {
      if (fs.existsSync(cand)) {
        return cand;
      }
    }

    return isWindows ? 'python' : 'python3';
  }

  /**
   * Preflights Python environment to verify required libraries.
   * @param {string} pythonPath
   * @returns {{ ok: boolean, error?: string }}
   */
  validatePythonEnvironment(pythonPath) {
    try {
      const env = getAugmentedEnv(this.projectRoot);
      const output = execFileSync(
        pythonPath,
        ['-c', 'import fastapi, uvicorn; print("CLIPFLOW_ENV_OK")'],
        {
          cwd: this.projectRoot,
          env,
          encoding: 'utf-8',
          timeout: 6000,
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );

      if (output.includes('CLIPFLOW_ENV_OK')) {
        return { ok: true };
      }
      return { ok: false, error: 'Unexpected output during environment preflight.' };
    } catch (err) {
      const msg = err && err.stderr ? err.stderr.toString().trim() : (err.message || String(err));
      return { ok: false, error: msg };
    }
  }

  /**
   * Checks if an HTTP endpoint responds with status 200 OK.
   * @param {number} port
   * @param {number} [timeoutMs]
   * @returns {Promise<boolean>}
   */
  async checkHealth(port, timeoutMs = 1200) {
    return new Promise((resolve) => {
      const req = http.get(
        {
          hostname: this.host,
          port,
          path: '/api/health',
          timeout: timeoutMs,
        },
        (res) => {
          if (res.statusCode === 200) {
            let data = '';
            res.on('data', (chunk) => {
              data += chunk;
            });
            res.on('end', () => {
              try {
                const parsed = JSON.parse(data);
                resolve(parsed && parsed.status === 'ok');
              } catch {
                resolve(true);
              }
            });
          } else {
            resolve(false);
          }
        }
      );

      req.on('error', () => resolve(false));
      req.on('timeout', () => {
        req.destroy();
        resolve(false);
      });
    });
  }

  /**
   * Finds an available port starting from the preferred port.
   * @param {number} startPort
   * @param {number} [maxAttempts]
   * @returns {Promise<number>}
   */
  async resolvePort(startPort, maxAttempts = 30) {
    for (let offset = 0; offset < maxAttempts; offset++) {
      const candidatePort = startPort + offset;

      // If Clipflow is already running on this port, reuse it
      const isClipflowHealthy = await this.checkHealth(candidatePort, 800);
      if (isClipflowHealthy) {
        this.appendLog(`Detected healthy existing Clipflow instance on port ${candidatePort}.`);
        this.alreadyRunning = true;
        return candidatePort;
      }

      // Check if TCP port is completely open to bind
      const isAvailable = await isPortAvailable(candidatePort, this.host);
      if (isAvailable) {
        return candidatePort;
      }

      this.appendLog(`Port ${candidatePort} is occupied by another application. Checking next port...`);
    }

    throw new Error(
      `Could not find an available TCP port in range ${startPort}..${startPort + maxAttempts}.`
    );
  }

  /**
   * Appends an entry to the circular log buffer.
   * @param {string} line
   */
  appendLog(line) {
    const timestamp = new Date().toISOString().substring(11, 23);
    this.logBuffer.push(`[${timestamp}] ${line}`);
    if (this.logBuffer.length > this.maxLogs) {
      this.logBuffer.shift();
    }
  }

  /**
   * Formats the log buffer for diagnostics.
   * @returns {string}
   */
  getRecentLogs() {
    return this.logBuffer.join('\n');
  }

  /**
   * Starts the FastAPI backend and waits for it to become healthy.
   * @param {(status: string) => void} [onStatusUpdate]
   * @returns {Promise<{ url: string, port: number }>}
   */
  async start(onStatusUpdate) {
    const update = (msg) => {
      this.appendLog(msg);
      if (onStatusUpdate) onStatusUpdate(msg);
    };

    update('Resolving Python interpreter...');
    const pythonPath = this.resolvePythonPath();
    update(`Python interpreter: ${pythonPath}`);

    // Preflight Python dependencies
    update('Verifying Python dependencies (FastAPI, Uvicorn)...');
    const preflight = this.validatePythonEnvironment(pythonPath);
    if (!preflight.ok) {
      const errorMsg =
        `The Python environment at "${pythonPath}" is missing required packages or failed verification.\n\n` +
        `Details:\n${preflight.error}\n\n` +
        `To fix this, create and install the virtual environment in the project directory:\n` +
        `  ./setup.sh\n` +
        `or:\n` +
        `  python3 -m venv .venv && .venv/bin/pip install -r requirements.txt`;
      throw new Error(errorMsg);
    }

    // Determine target port
    update('Checking network port availability...');
    this.port = await this.resolvePort(this.preferredPort);

    if (this.alreadyRunning) {
      update(`Connected to existing Clipflow backend on port ${this.port}.`);
      return { url: `http://${this.host}:${this.port}`, port: this.port };
    }

    const appPy = path.join(this.projectRoot, 'backend', 'app.py');
    if (!fs.existsSync(appPy)) {
      throw new Error(`Backend entrypoint not found at ${appPy}`);
    }

    update(`Starting Clipflow backend media engine on port ${this.port}...`);
    const args = [
      '-m',
      'uvicorn',
      'backend.app:app',
      '--host',
      this.host,
      '--port',
      String(this.port),
      '--log-level',
      'info',
    ];

    const env = getAugmentedEnv(this.projectRoot, {
      PORT: String(this.port),
      HOST: this.host,
      FRONTEND_URL: `http://${this.host}:${this.port}`,
    });

    this.process = spawn(pythonPath, args, {
      cwd: this.projectRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    if (this.process.stdout) {
      this.process.stdout.on('data', (chunk) => {
        const text = chunk.toString().trim();
        if (text) this.appendLog(`[STDOUT] ${text}`);
      });
    }

    if (this.process.stderr) {
      this.process.stderr.on('data', (chunk) => {
        const text = chunk.toString().trim();
        if (text) this.appendLog(`[STDERR] ${text}`);
      });
    }

    this.process.on('error', (err) => {
      this.appendLog(`[PROC ERROR] ${err.message}`);
    });

    this.process.on('exit', (code, signal) => {
      this.appendLog(`Backend process exited (code=${code}, signal=${signal})`);
      const wasUnexpected = !this.isShuttingDown;
      this.process = null;

      if (wasUnexpected && this.onUnexpectedExit) {
        this.onUnexpectedExit(
          new Error(`Clipflow media backend terminated unexpectedly (exit code ${code}).\n\nRecent logs:\n${this.getRecentLogs()}`)
        );
      }
    });

    // Poll health check with timeout
    const startTime = Date.now();
    const timeoutMs = 30000;
    update('Awaiting engine readiness...');

    while (Date.now() - startTime < timeoutMs) {
      if (!this.process && !this.alreadyRunning) {
        const logs = this.getRecentLogs();
        throw new Error(
          `Python backend engine terminated prematurely during initialization.\n\nDiagnostics:\n${logs}`
        );
      }

      const isHealthy = await this.checkHealth(this.port, 800);
      if (isHealthy) {
        update('Clipflow backend media engine ready.');
        return { url: `http://${this.host}:${this.port}`, port: this.port };
      }

      await new Promise((resolve) => setTimeout(resolve, 350));
    }

    // Timeout exceeded
    const logs = this.getRecentLogs();
    await this.stop();
    throw new Error(
      `Clipflow backend engine failed to respond within ${timeoutMs / 1000} seconds.\n\nDiagnostics:\n${logs}`
    );
  }

  /**
   * Gracefully terminates the backend process tree.
   * @returns {Promise<void>}
   */
  async stop() {
    this.isShuttingDown = true;
    if (this.alreadyRunning || !this.process) {
      return;
    }

    const proc = this.process;
    this.process = null;

    return new Promise((resolve) => {
      let forceKillTimer = null;

      const finish = () => {
        if (forceKillTimer) clearTimeout(forceKillTimer);
        resolve();
      };

      proc.once('exit', finish);

      // Attempt graceful SIGTERM
      try {
        proc.kill('SIGTERM');
      } catch {
        finish();
        return;
      }

      // Hard SIGKILL after 2.5s if still hanging
      forceKillTimer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          // Process already closed
        }
        finish();
      }, 2500);
    });
  }
}

module.exports = { BackendManager, isPortAvailable, getAugmentedEnv };
