// One stored form for photo and video links. Invoked by Vercel cron every 10 minutes from 03:00 to 03:50 PHT (see vercel.json):
// after the nightly clean-ups, when few people have live pages open. The work, its two switches and its gates are described in
// lib/storage/convert-media-links.ts; with both switches off a run only reads the report.
//
// Bearer auth (constant-time via assertCronAuth), admin-client guard, heartbeat, and run-outcome recording live in withCronHealth.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { convertMediaLinks } from '@/lib/cron-health/registry'
import { runMediaLinkJob } from '@/lib/storage/convert-media-links'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

export const GET = withCronHealth(convertMediaLinks, (sb) => runMediaLinkJob(sb))
