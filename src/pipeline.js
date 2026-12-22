import { SonarScout } from './scout.js';
import { TriageAgent } from './triage.js';
import { CheckpointManager } from './checkpoint.js';

const PIPELINE_ID = 'PIPELINE';

export class ScoutTriagePipeline {
  constructor(options = {}) {
    this.config = options.config || {};
    this.logger = options.logger || {
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {}
    };
    this.checkpointMgr = options.checkpointMgr || new CheckpointManager();
    this.scout = options.scout || new SonarScout({
      config: this.config,
      logger: this.logger,
      checkpointMgr: this.checkpointMgr,
      fetchImpl: options.fetchImpl
    });
    this.triage = options.triage || new TriageAgent({
      logger: this.logger,
      checkpointMgr: this.checkpointMgr
    });
  }

  async saveStageCheckpoint(stage, extra = {}) {
    const previous = this.checkpointMgr.loadCheckpoint(PIPELINE_ID) || {};
    await this.checkpointMgr.saveCheckpoint(PIPELINE_ID, {
      ...previous,
      key: PIPELINE_ID,
      status: stage === 'triage' ? 'triage_complete' : 'scout_complete',
      completedWorkflowStep: stage,
      lastCompletedStage: stage,
      ...extra
    });
  }

  async run() {
    this.logger.info('Starting Scout -> Triage pipeline');

    const scoutResult = await this.scout.scoutAndQueue();
    await this.saveStageCheckpoint('scout', {
      scouted: scoutResult.queueStats.total,
      scoutAdded: scoutResult.queueStats.added,
      scoutUpdated: scoutResult.queueStats.updated
    });
    this.logger.info('Scout stage checkpoint saved', scoutResult.queueStats);

    const triageStats = await this.triage.triageQueue();
    await this.saveStageCheckpoint('triage', {
      triageProcessed: triageStats.processed,
      triageSkipped: triageStats.skipped,
      triageSafe: triageStats.safe,
      triageNeedsHuman: triageStats.needsHuman
    });
    this.logger.info('Triage stage checkpoint saved', triageStats);

    const summary = {
      scout: scoutResult.queueStats,
      triage: triageStats
    };
    this.logger.info('Scout -> Triage pipeline completed', summary);
    return summary;
  }
}
