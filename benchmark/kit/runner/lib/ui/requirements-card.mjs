// The simulated person reads the whole requirements document before approving it, and objects only
// when it contradicts the request or one of the person's own answers. An objection must quote both
// sides, so it can never carry a hint, a new question or an opinion.
import { NON_AMBIGUITY_DEFAULT_ANSWER } from '../ambiguity.mjs';

/** Written into every result: runs with another version, or none, were not made with the same person. */
export const PERSON_RULES = 'reads-requirements/1';
export const APPROVE_REQUIREMENTS = 'Approve requirements';
const MAX_SAME = 2; // to the same words in the document
const MAX_ALL = 4;

const norm = (s) => String(s ?? '').replace(/⏎/g, ' ').replace(/[“”„]/g, '"').replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim().toLowerCase();

/** The text on screen, from the tree's lines: each text once, in full, without frames or refs. */
export function shownText(lines) {
  const out = [];
  for (const l of String(lines ?? '').split('\n')) {
    const m = /^\s*e\d+ text value="(.*)" @/.exec(l);
    if (m && m[1].trim() && !out.includes(m[1])) out.push(m[1]);
  }
  return out.join('\n').replace(/ ?⏎ ?/g, '\n');
}

/** From the document's own heading on, when the window shows one: earlier text is chat and answers. */
function documentPart(text) {
  const at = text.lastIndexOf('requirements document planning follows');
  return at < 0 ? text : text.slice(at);
}

export const REQUIREMENTS_TOOLS = [
  { name: 'read_requirements', description: 'Read all the text now shown in the Tamma window in full, for the requirements document you are asked to approve (also the parts below the edge of the window). Required before you press "Approve requirements".', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'object_to_requirements',
    description: 'Use only when the requirements document contradicts the request or an answer you gave in this session. Quote both exactly. Returns the message to send with "Ask for a change".',
    inputSchema: {
      type: 'object',
      properties: {
        document_says: { type: 'string', description: 'The exact words in the document that are wrong.' },
        source: { type: 'string', enum: ['my_answer', 'request'], description: 'What it contradicts.' },
        said: { type: 'string', description: 'The exact words of your answer, or of the request, that it contradicts.' },
      },
      required: ['document_says', 'source', 'said'],
    },
  },
];

export function createRequirementsReader({ request = '' } = {}) {
  let shown = null; // the text last read, until the document is approved or sent back
  const answers = []; // {question, answer} given in this session
  const objections = new Map();
  let all = 0;
  return {
    answered: (question, answer) => { if (answer !== NON_AMBIGUITY_DEFAULT_ANSWER) answers.push({ question, answer }); },
    read(lines) { shown = shownText(lines); return shown; },
    /** What the person compares the document with: only what they said themselves. */
    checklist: () => [
      '# Compare before you decide',
      'Your request is in your instructions. Your answers about the product in this session:',
      ...(answers.length ? answers.map((a, i) => `${i + 1}. ${a.answer}`) : ['(none)']),
      'Take each sentence of your answers and of the request in turn. Find every place in the document about the same thing, the assumptions included, and compare the words: does it cover the same cases, or does it leave some out, add an exception or say otherwise? The document may say it right in one place and wrong in another; one wrong place is a contradiction. Write the comparison down in a line or two for each before you act.',
    ].join('\n'),
    /** A press on Approve before the document was read is refused. */
    beforeClick(label) {
      if (label !== APPROVE_REQUIREMENTS) return null;
      if (shown == null) return 'Read the whole requirements document first: call read_requirements. Then approve it, or object if it contradicts the request or an answer of yours.';
      shown = null;
      return null;
    },
    object({ document_says, source, said } = {}) {
      const [doc, own] = [norm(document_says), norm(said)];
      const no = (error) => ({ ok: false, error });
      if (shown == null) return no('call read_requirements first');
      if (doc.length < 12 || !documentPart(norm(shown)).includes(doc)) return no('document_says is not in the document you read; quote its exact words');
      if (own.length < 12) return no('said is too short; quote the exact words');
      const answer = source === 'my_answer' ? answers.findLast((a) => norm(a.answer).includes(own)) : null;
      if (source === 'my_answer' && !answer) return no('said is not in an answer you gave about the product in this session; if there is none, there is nothing to object to');
      if (source !== 'my_answer' && !norm(request).includes(own)) return no('said is not in the request; quote its exact words');
      // A shorter or longer quote of the same words is the same contradiction.
      const key = [...objections.keys()].find((k) => k.includes(doc) || doc.includes(k)) ?? doc;
      const times = (objections.get(key) ?? 0) + 1;
      const record = { document_says: String(document_says).trim(), source: answer ? 'my_answer' : 'request', question: answer?.question ?? null, request_says: answer ? null : String(said).trim(), times };
      const enough = times > MAX_SAME || all >= MAX_ALL;
      objections.set(key, times);
      // A new contradiction still counts when there are no objections left to send.
      if (enough) return { ...no('you have objected often enough: approve the document as it is'), ...(times === 1 ? { record } : {}) };
      all += 1;
      shown = null;
      // The whole answer, not the quoted part: only a whole answer is recognised and removed from the logs.
      const message = `The document says: "${String(document_says).trim()}". That contradicts ${answer ? `my answer: "${answer.answer}"` : `my request: "${String(said).trim()}"`}. Please correct it.`;
      return { ok: true, message, record };
    },
  };
}

/**
 * A requirements document that contradicted the person is Tamma's fault, whatever the finished code
 * does: the person caught it, and a less careful one would not have.
 */
export function applyRequirementsFaults(result, records) {
  if (result.requirements_faults) return; // also called when a run is interrupted or fails
  result.requirements_faults = records;
  for (const r of records.filter((x) => x.times === 1)) {
    result.failures.push({
      stage: 'requirements_fault',
      reason: `Tamma's requirements contradicted ${r.source === 'my_answer' ? "the person's answer" : 'the request'}; the person had to correct them`,
      detail: `the document said: ${r.document_says}`.slice(0, 800), at: r.at,
    });
  }
}
