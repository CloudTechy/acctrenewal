#!/usr/bin/env node

/**
 * Simple Webhook Deployment Server
 * Runs on VPS to receive GitHub Actions deployment triggers
 * 
 * Usage: node deploy-webhook-server.js
 * Environment Variables:
 *   - PORT: Server port (default: 3001)
 *   - WEBHOOK_SECRET: Secret for HMAC signature validation
 *   - APP_DIR: Application directory (default: ~/acctrenewal)
 *   - DOCKER_COMPOSE_FILE: Docker compose file name (default: docker-compose.yml)
 *   - DOCKER_COMPOSE_FILE_PROD: Docker compose file for production (default: docker-compose.prod.yml)
 *   - DOCKER_COMPOSE_FILE_STAGING: Docker compose file for staging (default: docker-compose.staging.yml)
 */

const http = require('http');
const crypto = require('crypto');
const { execFile } = require('child_process');
const path = require('path');
const fs = require('fs');

// Utility: expand ~ in paths
const expandHome = (filePath) => {
  if (filePath.startsWith('~')) {
    return path.join(process.env.HOME || '', filePath.slice(1));
  }
  return filePath;
};

// Configuration
const PORT = process.env.PORT || 3001;
// No default: a known fallback lets anyone sign a deploy request, and the
// deploy runs with the Docker socket (TPD-1902). Refuse to start instead.
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || '';
if (WEBHOOK_SECRET.length < 32) {
  console.error('WEBHOOK_SECRET is missing or shorter than 32 characters; refusing to start.');
  process.exit(1);
}
const APP_DIR = expandHome(process.env.APP_DIR || '~/acctrenewal');
const COMPOSE_FILE = process.env.DOCKER_COMPOSE_FILE || 'docker-compose.yml';
const COMPOSE_FILE_PROD = process.env.DOCKER_COMPOSE_FILE_PROD || 'docker-compose.prod.yml';
const COMPOSE_FILE_STAGING = process.env.DOCKER_COMPOSE_FILE_STAGING || 'docker-compose.staging.yml';
const COMPOSE_CMD = process.env.DOCKER_COMPOSE_CMD || 'docker compose';
const LOG_FILE = path.join(APP_DIR, 'deploy.log');

// Utility: log with timestamp
const log = (message) => {
  const timestamp = new Date().toISOString();
  const logMessage = `[${timestamp}] ${message}\n`;
  console.log(logMessage);
  fs.appendFileSync(LOG_FILE, logMessage, (err) => {
    if (err) console.error('Failed to write log:', err);
  });
};

// Utility: execute shell commands safely (using execFile instead of exec)
const executeCommand = (command, args = [], cwd = APP_DIR) => {
  return new Promise((resolve, reject) => {
    log(`Executing: ${command} ${args.join(' ')}`);
    execFile(command, args, { cwd, shell: false }, (error, stdout, stderr) => {
      if (error) {
        log(`Error: ${error.message}`);
        reject(error);
      } else {
        if (stdout) log(`Output: ${stdout}`);
        if (stderr) log(`Stderr: ${stderr}`);
        resolve(stdout);
      }
    });
  });
};

const parseEnvFile = (envFilePath) => {
  if (!fs.existsSync(envFilePath)) {
    return {};
  }

  const envContent = fs.readFileSync(envFilePath, 'utf8');
  const result = {};

  for (const rawLine of envContent.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const separatorIndex = line.indexOf('=');
    if (separatorIndex <= 0) continue;

    const key = line.slice(0, separatorIndex).trim();
    const value = line.slice(separatorIndex + 1).trim();
    result[key] = value;
  }

  return result;
};

const redactPrefix = (value) => {
  const sanitized = String(value || '').trim();
  return sanitized ? `${sanitized.slice(0, 10)}...` : 'not-set';
};

const validatePaystackEnv = (envVars, envFileName) => {
  const errors = [];
  const warnings = [];
  const secretKey = String(envVars.PAYSTACK_SECRET_KEY || '').trim();
  const publicKey = String(envVars.NEXT_PUBLIC_PAYSTACK_PUBLIC_KEY || '').trim();

  if (!secretKey) {
    errors.push(`PAYSTACK_SECRET_KEY is missing in ${envFileName}`);
  } else if (secretKey.startsWith('pk_')) {
    errors.push(`PAYSTACK_SECRET_KEY in ${envFileName} is a public key (pk_) and must be a secret key (sk_)`);
  } else if (!secretKey.startsWith('sk_')) {
    warnings.push(`PAYSTACK_SECRET_KEY in ${envFileName} does not start with sk_`);
  }

  if (!publicKey) {
    warnings.push(`NEXT_PUBLIC_PAYSTACK_PUBLIC_KEY is missing in ${envFileName}`);
  } else if (!publicKey.startsWith('pk_')) {
    errors.push(`NEXT_PUBLIC_PAYSTACK_PUBLIC_KEY in ${envFileName} must start with pk_`);
  }

  return {
    errors,
    warnings,
    secretPrefix: redactPrefix(secretKey),
    publicPrefix: redactPrefix(publicKey),
  };
};

// Validate webhook signature
const validateSignature = (payload, signature) => {
  const hmac = crypto.createHmac('sha256', WEBHOOK_SECRET);
  hmac.update(payload);
  const computedSignature = hmac.digest('hex');
  return crypto.timingSafeEqual(
    Buffer.from(signature),
    Buffer.from(computedSignature)
  );
};

// Handle deployment
const handleDeployment = async (data) => {
  // SECURITY: Use fixed values to prevent command injection
  const deployEnv = data.environment === 'production' ? 'production' : 'staging';
  const branch = deployEnv === 'production' ? 'master' : 'dev/cloudtechy';
  const image = deployEnv === 'production'
    ? 'cloudtechy/acctrenewal:prod'
    : 'cloudtechy/acctrenewal:staging';
  const preferredCompose = deployEnv === 'production' ? COMPOSE_FILE_PROD : COMPOSE_FILE_STAGING;
  const composeFile = fs.existsSync(path.join(APP_DIR, preferredCompose))
    ? preferredCompose
    : COMPOSE_FILE;
  
  log(`🚀 Starting deployment for ${deployEnv} (${branch})`);
  
  try {
    // Step 1: Navigate to app directory
    log(`📂 Working directory: ${APP_DIR}`);
    if (!fs.existsSync(APP_DIR)) {
      log(`❌ Directory not found: ${APP_DIR}`);
      throw new Error(`Directory not found: ${APP_DIR}`);
    }

    // Step 1.5: Configure Git to use HTTPS instead of SSH (if needed)
    log(`🔧 Configuring Git for HTTPS...`);
    await executeCommand('git', ['config', '--local', 'url.https://github.com/.insteadOf', 'git@github.com:'], APP_DIR).catch(() => {});
    await executeCommand('git', ['config', '--local', 'url.https://.insteadOf', 'git://'], APP_DIR).catch(() => {});

    // Step 2: Pull latest code (force sync to avoid divergent branches)
    log(`📥 Pulling latest code...`);
    await executeCommand('git', ['fetch', 'origin', branch], APP_DIR);
    await executeCommand('git', ['reset', '--hard', `origin/${branch}`], APP_DIR);

    // Step 3: Pull latest Docker image
    log(`🐳 Pulling Docker image: ${image}...`);
    await executeCommand('docker', ['pull', image], APP_DIR);

    // Step 4: Load environment variables
    log(`⚙️  Loading environment variables...`);
    const envFile = deployEnv === 'production' ? '.env' : '.env.staging';
    const envFilePath = path.join(APP_DIR, envFile);
    if (!fs.existsSync(envFilePath)) {
      log(`⚠️  Warning: ${envFile} not found in ${APP_DIR}`);
    } else {
      const envVars = parseEnvFile(envFilePath);
      const paystackValidation = validatePaystackEnv(envVars, envFile);

      log(`[ENV_VALIDATE] Paystack keys for ${envFile}: secret=${paystackValidation.secretPrefix}, public=${paystackValidation.publicPrefix}`);

      if (paystackValidation.warnings.length > 0) {
        log(`[ENV_VALIDATE] Warnings: ${paystackValidation.warnings.join(' | ')}`);
      }

      if (paystackValidation.errors.length > 0) {
        throw new Error(`[ENV_VALIDATE] ${paystackValidation.errors.join(' | ')}`);
      }
    }

    // Step 5: Backup current docker-compose.yml
    const composePath = path.join(APP_DIR, composeFile);
    const timestamp = Date.now();
    const backupPath = `${composePath}.backup.${timestamp}`;
    if (fs.existsSync(composePath)) {
      log(`💾 Backing up docker-compose file...`);
      await executeCommand('cp', [composeFile, backupPath], APP_DIR);
    }

    // Step 6: Stop and remove ONLY the app container (keep webhook running)
    log(`🧹 Stopping app container...`);
    await executeCommand('docker', ['stop', 'acctrenewal-app'], APP_DIR).catch(
      () => log(`App container not running`)
    );
    
    log(`🗑️  Removing app container...`);
    await executeCommand('docker', ['rm', 'acctrenewal-app'], APP_DIR).catch(
      () => log(`No app container to remove`)
    );

    // Step 7: Start new app container (webhook stays running)
    log(`🚀 Starting new app container with image ${image}...`);
    await executeCommand(
      'docker',
      ['compose', '-f', composeFile, 'up', '-d', '--no-build', 'acctrenewal-app'],
      APP_DIR
    );

    // Step 7.5: Verify image was pulled (for debugging cache issues)
    log(`🔍 Verifying fresh image deployment...`);
    const imageInfo = await executeCommand(
      'docker',
      ['inspect', '-f', '{{.Created}}', image],
      APP_DIR
    ).catch(() => 'Image info unavailable');
    log(`Image created at: ${String(imageInfo).trim()}`);

    // Step 8: Wait for service startup
    log(`⏳ Waiting for service to start...`);
    await new Promise((resolve) => setTimeout(resolve, 10000));

    // Step 9: Health check (use container health status)
    log(`🏥 Performing health check...`);
    let healthOk = false;
    for (let i = 0; i < 8; i++) {
      try {
        const healthStatus = await executeCommand(
          'docker',
          ['inspect', '-f', '{{.State.Health.Status}}', 'acctrenewal-app'],
          APP_DIR
        );
        const status = healthStatus.trim();
        if (status === 'healthy') {
          healthOk = true;
          log(`✅ Health check passed!`);
          break;
        }
        log(`Health check status: ${status}, retrying in 5s...`);
      } catch (err) {
        log(`Health check attempt ${i + 1}/8 failed, retrying in 5s...`);
      }
      if (i < 7) {
        await new Promise((resolve) => setTimeout(resolve, 5000));
      } else {
        log(`❌ Health check failed after 8 attempts`);
      }
    }

    if (!healthOk) {
      throw new Error('Health check failed - deployment unsuccessful');
    }

    // Step 10: Cleanup
    log(`🧹 Cleaning up old Docker images...`);
    await executeCommand('docker', ['image', 'prune', '-f', '--filter', 'until=72h'], APP_DIR).catch(
      () => log(`No images to prune`)
    );

    log(`✅ Deployment successful! Env: ${deployEnv}, Branch: ${branch}, Image: ${image}`);
    return { success: true, message: 'Deployment successful' };

  } catch (error) {
    log(`❌ Deployment failed: ${error.message}`);
    log(`🔄 Attempting to restore from backup...`);
    try {
      // Find latest backup by listing and sorting
      const backupFiles = fs.readdirSync(APP_DIR)
        .filter(f => f.startsWith(`${composeFile}.backup.`))
        .sort()
        .reverse();
      
      if (backupFiles.length > 0) {
        const latestBackup = backupFiles[0];
        await executeCommand('cp', [latestBackup, composeFile], APP_DIR);
        await executeCommand('docker', ['compose', '-f', composeFile, 'down'], APP_DIR).catch(() => {});
        // Ensure stale container name does not block rollback
        await executeCommand('docker', ['rm', '-f', 'acctrenewal-app'], APP_DIR).catch(() => {});
        await executeCommand('docker', ['compose', '-f', composeFile, 'up', '-d'], APP_DIR);
        log(`✅ Rollback successful`);
      }
    } catch (rollbackErr) {
      log(`❌ Rollback failed: ${rollbackErr.message}`);
    }
    throw error;
  }
};

// Create HTTP server
const server = http.createServer(async (req, res) => {
  if (req.method === 'POST' && req.url === '/deploy') {
    let body = '';

    req.on('data', (chunk) => {
      body += chunk.toString();
    });

    req.on('end', async () => {
      try {
        // Validate signature
        const signature = req.headers['x-webhook-signature'];
        if (!signature) {
          log(`❌ Missing webhook signature`);
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Missing webhook signature' }));
          return;
        }

        if (!validateSignature(body, signature)) {
          log(`❌ Invalid webhook signature`);
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid webhook signature' }));
          return;
        }

        // Parse payload
        const data = JSON.parse(body);
        
        // SECURITY: Strict allowlist validation
        if (typeof data !== 'object' || data === null) {
          log(`❌ Invalid payload: not an object`);
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid payload format' }));
          return;
        }
        
        const allowedBranchesByEnv = {
          production: ['master', 'refs/heads/master'],
          staging: ['dev/cloudtechy', 'refs/heads/dev/cloudtechy']
        };
        const allowedImagesByEnv = {
          production: ['cloudtechy/acctrenewal:prod'],
          staging: ['cloudtechy/acctrenewal:staging']
        };

        let deployEnv = data.environment;
        if (deployEnv !== 'production' && deployEnv !== 'staging') {
          if (allowedBranchesByEnv.production.includes(data.branch)) {
            deployEnv = 'production';
          } else if (allowedBranchesByEnv.staging.includes(data.branch)) {
            deployEnv = 'staging';
          }
        }

        if (deployEnv !== 'production' && deployEnv !== 'staging') {
          log(`❌ Invalid environment: ${data.environment}`);
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid environment' }));
          return;
        }

        // Only allow expected branches per environment
        const allowedBranches = allowedBranchesByEnv[deployEnv];
        if (!allowedBranches.includes(data.branch)) {
          log(`❌ Unauthorized branch: ${data.branch}`);
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized branch' }));
          return;
        }
        
        // Only allow specific image per environment
        const allowedImages = allowedImagesByEnv[deployEnv];
        if (data.image && !allowedImages.includes(data.image)) {
          log(`❌ Unauthorized image: ${data.image}`);
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized image' }));
          return;
        }
        
        const normalizedPayload = {
          ...data,
          environment: deployEnv,
          image: data.image || allowedImages[0]
        };

        log(`✅ Webhook validated for ${deployEnv} (${data.branch})`);

        // Handle deployment asynchronously
        handleDeployment(normalizedPayload)
          .then((result) => {
            log(`✅ Deployment completed successfully`);
          })
          .catch((error) => {
            log(`❌ Deployment error: ${error.message}`);
          });

        // Respond immediately
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          message: 'Deployment initiated',
          branch: data.branch,
          environment: deployEnv
        }));

      } catch (error) {
        log(`❌ Request error: ${error.message}`);
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: error.message }));
      }
    });

  } else if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', timestamp: new Date().toISOString() }));

  } else {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  }
});

// Start server
server.listen(PORT, () => {
  log(`🌐 Webhook server running on port ${PORT}`);
  log(`📝 Logs: ${LOG_FILE}`);
  log(`🔐 Webhook endpoint: http://0.0.0.0:${PORT}/deploy`);
  log(`🏥 Health check: http://0.0.0.0:${PORT}/health`);
});

// Handle errors
server.on('error', (error) => {
  log(`❌ Server error: ${error.message}`);
  process.exit(1);
});

// Graceful shutdown
process.on('SIGTERM', () => {
  log(`⛔ Received SIGTERM, shutting down gracefully`);
  server.close(() => {
    log(`✅ Server closed`);
    process.exit(0);
  });
});
