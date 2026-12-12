// lib/offline/register-handlers.ts
// Side-effect module imported once by QueueRunner so EVERY replay handler is
// registered no matter which page mounted the runner (a queued item's form page
// may never be open when the queue drains). The single registration site —
// QueueRunner never changes when a new form joins the queue.

import { registerQueueHandler } from './queue-handlers'
import { makeGuardUirHandler } from './handlers/guard-uir'
import { makeGuardArrivalHandler } from './handlers/guard-arrival'
import { makeFormDataRedirectHandler } from './handlers/form-data-redirect'
import { makeSoundoffHandler } from './handlers/soundoff'
import { submitGuardUIR } from '@/app/dashboard/reports/guard/uir/actions'
import { recordDeploymentSoundoff } from '@/lib/deployment-soundoff/record'
import { submitBeyond12Hours } from '@/app/dashboard/reports/beyond-12-hours/actions'
import { fileBeyond12, updateBeyond12 } from '@/lib/beyond-12/actions'
import { submitSASoundoff } from '@/app/dashboard/reports/securityassistant/soundoff/actions'
import { submitSAInspectionDet as submitSAInspectionDetMcdo } from '@/app/dashboard/reports/securityassistant/inspection/det/actions'
import { submitSAInspectionDet as submitSAInspectionDetPs } from '@/app/dashboard/reports/securityassistant/planet-sports/inspection/det/actions'
import { submitSAOtherActivity } from '@/app/dashboard/reports/securityassistant/inspection/other/actions'
import { submitSACriticalIncident } from '@/app/dashboard/reports/securityassistant/critical-incident/actions'
import { submitAugmentationReport } from '@/app/dashboard/supervisors-portal/daily-reports/actions'
import { submitGuardSoundoff } from '@/app/dashboard/reports/guard/soundoff/actions'
import { submitSAInspectionSP as submitSAInspectionSPMcdo } from '@/app/dashboard/reports/securityassistant/mcdonalds/inspection/actions'
import { submitSAInspectionSP as submitSAInspectionSPPs } from '@/app/dashboard/reports/securityassistant/planet-sports/inspection/actions'

registerQueueHandler('guard-uir', makeGuardUirHandler(submitGuardUIR))
registerQueueHandler('guard-arrival', makeGuardArrivalHandler((input) => recordDeploymentSoundoff({ ...input, signedOutThrows: true })))
registerQueueHandler('beyond-12-hours', makeFormDataRedirectHandler((fd) => submitBeyond12Hours({ error: undefined }, fd)))
// The supervisor's Beyond 12 / Unmanned Post report: an item with an id is an edit (the queue item's id is its op id), otherwise a new filing.
registerQueueHandler('beyond-12-supervisor', makeFormDataRedirectHandler((fd) => (fd.get('id') ? updateBeyond12 : fileBeyond12)({}, fd)))
registerQueueHandler('sa-inspection-det-mcdo', makeFormDataRedirectHandler((fd) => submitSAInspectionDetMcdo({ error: undefined }, fd)))
registerQueueHandler('sa-inspection-det-ps', makeFormDataRedirectHandler((fd) => submitSAInspectionDetPs({ error: undefined }, fd)))
registerQueueHandler('sa-other-activity', makeFormDataRedirectHandler((fd) => submitSAOtherActivity({ error: undefined }, fd)))
registerQueueHandler('sa-critical-incident', makeFormDataRedirectHandler((fd) => submitSACriticalIncident({ error: undefined }, fd)))
registerQueueHandler('augmentation', makeFormDataRedirectHandler((fd) => submitAugmentationReport(fd)))
registerQueueHandler('sa-soundoff', makeSoundoffHandler(submitSASoundoff))
registerQueueHandler('guard-soundoff', makeSoundoffHandler(submitGuardSoundoff))
registerQueueHandler('sa-inspection-sp-mcdo', makeFormDataRedirectHandler((fd) => submitSAInspectionSPMcdo({ error: undefined }, fd)))
registerQueueHandler('sa-inspection-sp-ps', makeFormDataRedirectHandler((fd) => submitSAInspectionSPPs({ error: undefined }, fd)))

export {}
