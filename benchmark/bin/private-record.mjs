// Collect account identifiers before projecting the run so they can also be removed from evidence text.
export function privateRecord(source, projected) {
  const accounts = new Set()
  function collect(value, key) {
    if (Array.isArray(value)) value.forEach(v => collect(v, key))
    else if (value && typeof value === 'object') Object.entries(value).forEach(([k,v]) => collect(v,k))
    else if (typeof value === 'string' && value && ['account','accounts','instance_id'].includes(key)) accounts.add(value)
  }
  collect(source)
  const identifiers = [...accounts].sort((a,b) => b.length-a.length)
  function scrub(value) {
    if (Array.isArray(value)) return value.map(scrub)
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
      .filter(([k]) => !/^(?:accounts?|instance_id|transcripts?|events|command|.*(?:_dir|_folder|_path)|path)$/.test(k))
      .map(([k,v]) => [clean(k),scrub(v)]))
    return typeof value === 'string' ? clean(value) : value
  }
  function clean(text) {
    let safe = text.replace(/-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n]*PRIVATE KEY-----|$)|\b(?:sk-|ghp_|github_pat_)[\w-]{8,}/g,'[redacted]')
      .replace(/(?:~|\/(?:Users|Volumes|home|private|var|tmp|opt|Applications|Library|mnt|workspace))\/[^\s'"`,;)\]}]*|[A-Za-z]:\\[^\s'"`,;)\]}]*/g,'[path]')
      .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi,'[email]')
    for (const id of identifiers) if (!['claude','codex','openai','tamma','gemini'].includes(id.toLowerCase())) safe=safe.split(id).join('[account]')
    return safe
  }
  return scrub(projected)
}

export function desktopRecord(src) {
  // Select benchmark data only. Desktop configuration, transcripts and account inventories stay on the runner.
  const record = Object.fromEntries(['schema','run_id','setup','task','task_version','starter_sha256','run_index','started_at','ended_at','wall_time_s',
    'active_task_time_s','time_limit_s','total_elapsed_s','on_time_limit_minutes','timing',
    'outcome','end_reason','kit_checks','quality_checks','verdicts','failures','diff','roles_used','ceiling_minutes',
    'too_slow','asked_before_building','orchestrator_done'].filter(k => k in src).map(k => [k,src[k]]))
  if (src.ambiguity && typeof src.ambiguity === 'object') {
    const amb = Object.fromEntries(
      ['asked_before_building','checked_by_pass','checked_by_passed','checked_by_total','incomplete']
        .filter(k => k in src.ambiguity).map(k => [k, src.ambiguity[k]]))
    if (Array.isArray(src.ambiguity.checks)) {
      amb.checks = src.ambiguity.checks.map(c => Object.fromEntries(
        ['id','ok','detail','passed','total','incomplete'].filter(k => k in c).map(k => [k, c[k]])))
    }
    record.ambiguity = amb
  }
  record.driver = 'ui'
  record.needed_person = {
    total: src.needed_person?.total,
    ...(Array.isArray(src.needed_person?.list)
      ? {
          list: src.needed_person.list.map(e => Object.fromEntries(
            ['n','at','action','kind','stage','question_id','message_id','request_id','task_id','asked_by','initiated_by','prompted','before_building','about_ambiguity']
              .filter(k => k in e).map(k => [k, e[k]]))),
        }
      : {}),
  }
  record.person_exchanges = src.person_exchanges?.map(e => Object.fromEntries(
    ['at','action','kind','stage','question_id','message_id','request_id','task_id','asked_by','initiated_by','prompted','before_building','about_ambiguity']
      .filter(k => k in e).map(k => [k, e[k]])))
  record.ranking = { id: src.ranking?.id }
  record.orchestrator = { provider: 'tamma-desktop', model: src.orchestrator.model }
  record.app = { version: src.app?.version }
  record.ai = { totals: src.ai?.totals, by_role: src.ai?.by_role?.map(role => Object.fromEntries(
    ['role','model','turns','input_tokens','output_tokens','cache_read_tokens','cache_write_tokens','seconds','cost_usd_est'].filter(k => k in role).map(k => [k, role[k]]))) }
  return record
}
