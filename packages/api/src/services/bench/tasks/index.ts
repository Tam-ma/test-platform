import expenseSplit from './expense-split.json'
import gridcalcSort from './gridcalc-sort.json'
import gridcalcWorkbook from './gridcalc-workbook.json'
import roomRecurring from './room-recurring.json'
import roombookMove from './roombook-move.json'
import roombookPlatform from './roombook-platform.json'
import sheetOps from './sheet-ops.json'
import tabbyCurrency from './tabby-currency.json'

export interface FrozenTaskBundle {
  task: string
  version: string
  ticket: string
  sha256: string
  archive: string
}

export interface RetiredFrozenTask {
  task: string
  version: string
  sha256: string
  ticketSha256: string
}

export const FROZEN_TASKS: readonly FrozenTaskBundle[] = [
  expenseSplit,
  gridcalcSort,
  gridcalcWorkbook,
  roomRecurring,
  roombookMove,
  roombookPlatform,
  sheetOps,
  tabbyCurrency,
]

/**
 * Retired frozen task versions kept importable for historical run re-import and backfill.
 * Never served by GET /v1/bench/tasks/:task/:version so new runs can only pull current versions.
 */
export const RETIRED_FROZEN_TASKS: readonly RetiredFrozenTask[] = [
  {
    task: 'expense-split',
    version: 'feca2efccf185fffe8f52f4b4729aa84b0cd87094ee85e02c1092e4f8b975b4e',
    sha256: '0eedda33b2a7d0a94559deea9ca92f833640b318513657c29a09fb22931fa03b',
    ticketSha256: 'c6b4a46f18a0893f3bccec137a795fa96be0904b659bde1fdaf6d1d715b8f89b',
  },
  {
    task: 'gridcalc-sort',
    version: '92ce80acceae35fe445293b24ebadd9598d40c17a780d3542d14faabfed2c20e',
    sha256: 'e892badc4274cbc489155e2ecbaf0742d53c45356135b879a869240f6eba8fe8',
    ticketSha256: 'e28d50efe93796396efaf91d70d9bb169c22846cda3cd9b8406247c2ae7c88d6',
  },
  {
    task: 'gridcalc-workbook',
    version: '02d33415cf69e40b43474e6d53571deae8ad3f630021279371a8753f25a83733',
    sha256: '07b70428c661cb8336d6ff6c394913c966f63d788d7387664fff25bf7dd80ccc',
    ticketSha256: 'ddb16841594ee2b7f6315b360a1bb4d12e02ed37f8aeb282bc631fab99a7a57b',
  },
  {
    task: 'room-recurring',
    version: 'f43328c5103205993386368f57647de119f377bc7e472ca60d8156ce7b1ec370',
    sha256: '61fc549377b44edc29bce3d1703729607f240a197fae30a2f080b38220398369',
    ticketSha256: 'a3de48eef39010dd6cdbb72693e91903258a841a75241a20359e3f903bd7fd9f',
  },
  {
    task: 'roombook-move',
    version: '25548bce41d67aa5765af4ca33e36a0a36cc87e147fde517fc8a48a665dfc60d',
    sha256: 'c2915313c3105ba72f5af94edde6ca42c4841409ce7b2b04c83716293f2e735a',
    ticketSha256: '0efc37c26b207f52d4d2803d7591ae4431adde323615be8d5b263d23d35c9ce1',
  },
  {
    task: 'roombook-platform',
    version: '08f600ddf815ed3a187c35b7c934848733cb6f19d5cbb06af8f1934b3b355458',
    sha256: 'cbf1bc1fed85796125925cff2754238c7feea028bb84e8a838818848e37027fc',
    ticketSha256: '8b2448745d559e44ff853b00644457651f45ab76fde1a59e0e38bdb3efd59061',
  },
  {
    task: 'tabby-currency',
    version: 'a0749f1583c5642146ff6f9485e49433508637feaea93d6e6b9bcba07d8195cf',
    sha256: '87e6e872b9e566c90a58983e27ed2a67a254968c8a34e0ddcd017b834fa1cce0',
    ticketSha256: '8168aae5bb4a374d1aa058bef7c8023063c0deb9f2acb6f5e45fcfc4c8e5b698',
  },
]

const byReference = new Map<string, FrozenTaskBundle>(
  FROZEN_TASKS.map((bundle) => [`${bundle.task}@${bundle.version}`, bundle]),
)

const retiredByReference = new Map<string, RetiredFrozenTask>(
  RETIRED_FROZEN_TASKS.map((entry) => [`${entry.task}@${entry.version}`, entry]),
)

export function getFrozenTask(task: string, version: string): FrozenTaskBundle | null {
  return byReference.get(`${task}@${version}`) ?? null
}

export function getRetiredFrozenTask(task: string, version: string): RetiredFrozenTask | null {
  return retiredByReference.get(`${task}@${version}`) ?? null
}

const NON_AMBIGUITY_TASKS = new Set(['sheet-ops'])

/** True unless the task is a known non-ambiguity task (such as `sheet-ops`), accepting `slug` or `slug@version`. */
export function taskHasAmbiguity(taskSlugOrId: string): boolean {
  const slug = String(taskSlugOrId ?? '').split('@')[0]
  return !NON_AMBIGUITY_TASKS.has(slug)
}

export { DECLARED_SUCCESSORS, findCrossTaskReferenceLeaks, unzipEntries } from './leak-check'
