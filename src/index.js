import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { loadConfig } from './config.js';
import { Logger } from './logger.js';
import { CheckpointManager } from './checkpoint.js';
import { SonarScout } from './scout.js';
import { TriageAgent } from './triage.js';
import { ScoutTriagePipeline } from './pipeline.js';
import { OmegaOrchestrator } from './omega-orchestrator.js';

export async function main() {
  const logger = new Logger({ consoleEnabled: true });
  logger.info('Night Shift starting up');

  const args = process.argv.slice(2);
  const scoutOnly = args.includes('--scout') || args.includes('scout');
  const triageOnly = args.includes('--triage') || args.includes('triage');
  const omegaOnly = args.includes('--omega') || args.includes('omega');

  try {
    const config = loadConfig();
    logger.info('Configuration loaded successfully', { targetRepo: config.TARGET_REPO, projectKey: config.SONAR_PROJECT_KEY });

    const checkpointMgr = new CheckpointManager();

    if (scoutOnly) {
      logger.info('Running SonarCloud Scout explicitly');
      const scout = new SonarScout({ config, logger, checkpointMgr });
      const { queueStats } = await scout.scoutAndQueue();
      logger.info('Scout run finished successfully', queueStats);
    } else if (triageOnly) {
      logger.info('Running Triage Agent explicitly');
      const triage = new TriageAgent({ logger, checkpointMgr });
      const stats = await triage.triageQueue();
      logger.info('Triage run finished successfully', stats);
    } else if (omegaOnly) {
      logger.info('Running Omega-orchestrated Scout -> Triage -> Fixer -> Verify workflow');
      const orchestrator = new OmegaOrchestrator({
        config,
        logger,
        checkpointMgr,
        workspaceDir: config.FIXER_WORKSPACE || null,
        liveFixingAuthorized: false,
        reportDir: 'runs'
      });
      const summary = await orchestrator.run();
      logger.info('Omega workflow finished successfully', summary);
    } else {
      logger.info('Running Scout -> Triage pipeline');
      const pipeline = new ScoutTriagePipeline({ config, logger, checkpointMgr });
      const summary = await pipeline.run();
      logger.info('Pipeline run finished successfully', summary);
    }
  } catch (err) {
    logger.error('Execution failed', { error: err.message });
    process.exitCode = 1;
  } finally {
    try {
      await logger.close();
    } catch (err) {
      logger.error('Logger cleanup failed', { error: err.message });
      process.exitCode = 1;
    }
  }
}

const currentFile = fileURLToPath(import.meta.url);

export async function startCli(run = main) {
  try {
    await run();
  } catch (err) {
    console.error('Night Shift failed', err);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(currentFile)) {
  startCli().catch((err) => {
    console.error('Night Shift failed', err);
    process.exitCode = 1;
  });
}
