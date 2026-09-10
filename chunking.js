// Chunking strategies for map-reduce summarization.
//
// The text is split into small "atoms" (sentences, or pieces of very long sentences), each tagged with the
// kind of boundary in front of it. Chunks are then filled up to a token budget and cut at the strongest
// boundary near the end of that budget, so they tend to end where a section, page or paragraph ends
// (or, with the semantic strategy, where the topic changes).
const axios = require('axios');

// How good a place each boundary is to end a chunk, and how atoms are joined back into text
const BOUNDARIES = {
  section: { score: 1, joiner: '\n\n' }, // a heading starts here
  page: { score: 0.7, joiner: '\n\n' }, // page break between paragraphs
  paragraph: { score: 0.5, joiner: '\n\n' },
  sentence: { score: 0.2, joiner: ' ' },
  line: { score: 0.1, joiner: '\n' }, // inside long blocks without sentence punctuation (lists, tables)
  word: { score: 0, joiner: ' ' }, // inside very long lines
  afterHeading: { score: -1, joiner: '\n' } // keeps a heading together with the text that follows it
};

const STRATEGIES = ['structure', 'semantic', 'fixed'];

const HAS_WORD = /\p{L}{2,}/u; // lines without a word are page numbers, bullets, rules...
const ENDS_SENTENCE = /[.!?…:]["'”’)\]]*$/u;
const ENDS_WITH_PUNCTUATION = /[.,;:!?…]["'”’)\]]*$/u;
const STARTS_CAPITALIZED = /^["“(]?[\p{Lu}\p{N}]/u;
const STARTS_LOWERCASE = /^\p{Ll}/u;
const SENTENCE_BREAK = /(?<=[.!?…]["'”’)\]]*)\s+(?=["'“‘(\[]?[\p{Lu}\p{N}])/u;

const estimateTokens = (text, charsPerToken) => Math.ceil(text.length / charsPerToken);

// Splits a document (an array of page texts) into chunks of at most maxTokens estimated tokens.
// Returns [{ text, tokens, endsAt }], where endsAt is the kind of boundary the chunk was cut at.
async function chunkDocument(pages, options) {
  const { strategy, maxTokens, overlap = 0, minFill = 0.5, charsPerToken = 4, headingPatterns = [], semantic = {} } = options;
  if (!STRATEGIES.includes(strategy)) {
    throw new Error(`Unknown chunking strategy "${strategy}" (expected ${STRATEGIES.join(', ')})`);
  }

  // Atoms stay well below the chunk size so there are always several places to cut
  const maxAtomChars = Math.max(1, Math.floor((maxTokens / 8) * charsPerToken));
  const atoms = toAtoms(splitIntoBlocks(pages, headingPatterns), maxAtomChars, charsPerToken);
  if (atoms.length === 0) return [];

  const shifts = strategy === 'semantic' ? await topicShiftScores(atoms, semantic) : null;
  const scores = atoms.map((atom, i) =>
    strategy === 'fixed' ? 0 : BOUNDARIES[atom.boundary].score + (shifts ? shifts[i] : 0));

  return pack(atoms, scores, {
    maxTokens,
    overlapTokens: Math.floor(maxTokens * overlap),
    minFill: strategy === 'fixed' ? 1 : minFill
  });
}

// Groups lines into headings and paragraphs. PDF text has a line break after every visual line, so a paragraph
// end is inferred from a line that finishes a sentence well before the width of the lines around it.
function splitIntoBlocks(pages, headingPatterns) {
  const lines = [];
  pages.forEach((page, p) => page.split(/\r?\n/).forEach((raw, i) => {
    const text = raw.trim();
    lines.push({ text, page: p, pageStart: p > 0 && i === 0, layout: HAS_WORD.test(text) });
  }));
  markRunningLines(lines, pages.length);

  // Only lines with words count for layout; page numbers, rules and running headers/footers are kept but ignored
  const layoutLines = lines.filter(line => line.layout);
  layoutLines.forEach((line, j) => {
    // Full width around this line: the second longest of its neighbours, so one unusually wide line doesn't count.
    // Measuring locally copes with pages that mix columns, boxes and tables.
    const widths = layoutLines.slice(Math.max(0, j - 5), j + 6).map(other => other.text.length).sort((a, b) => b - a);
    line.short = line.text.length < 0.8 * (widths.length > 1 ? widths[1] : widths[0]);
    line.next = layoutLines[j + 1] || null;
  });

  // A short capitalized line without final punctuation or sentence breaks, followed by the start of a paragraph
  // (not by more short lines, as in tables and lists, nor by the lowercase rest of a wrapped sentence)
  const looksLikeHeading = line =>
    STARTS_CAPITALIZED.test(line.text) && !ENDS_WITH_PUNCTUATION.test(line.text) && !SENTENCE_BREAK.test(line.text) &&
    line.next !== null && !STARTS_LOWERCASE.test(line.next.text) &&
    (!line.next.short || ENDS_WITH_PUNCTUATION.test(line.next.text));

  const blocks = [];
  let block = null;
  let previous = null; // last layout line
  let blankLine = false;
  let pageBreak = false;
  const startBlock = boundary => {
    block = { boundary, lines: [] };
    blocks.push(block);
  };

  for (const line of lines) {
    pageBreak = pageBreak || line.pageStart;
    if (!line.text) {
      blankLine = true;
      continue;
    }
    if (!line.layout) {
      if (!block) startBlock('section');
      block.lines.push(line.text);
      continue;
    }

    // Heading patterns only need the previous sentence to be complete; layout-based detection also needs the
    // previous line to look like the end of a paragraph
    const afterSentence = !previous || previous.heading || blankLine || ENDS_SENTENCE.test(previous.text);
    const afterParagraph = afterSentence && (!previous || previous.heading || blankLine || previous.short);
    line.heading = line.short && afterSentence &&
      (headingPatterns.some(pattern => pattern.test(line.text)) || (afterParagraph && looksLikeHeading(line)));

    let boundary = null; // the line continues the current paragraph
    if (!previous) boundary = 'section';
    else if (previous.heading) boundary = 'afterHeading';
    else if (line.heading) boundary = 'section';
    else if (afterParagraph) boundary = pageBreak ? 'page' : 'paragraph';

    if (boundary || !block) startBlock(boundary || 'paragraph');
    block.lines.push(line.text);
    previous = line;
    blankLine = pageBreak = false;
  }

  return blocks;
}

// Marks running headers and footers (the same text, ignoring numbers, at the top or bottom of many pages) as non-layout
function markRunningLines(lines, pageCount) {
  if (pageCount < 4) return;
  const pageLines = Array.from({ length: pageCount }, () => []);
  lines.forEach(line => { if (line.layout) pageLines[line.page].push(line); });

  const edgeLines = pageLines.flatMap(page => [...new Set([...page.slice(0, 2), ...page.slice(-2)])]);
  const keyOf = line => line.text.replace(/\d+/g, '#').replace(/\s+/g, ' ').toLowerCase();
  const counts = new Map();
  edgeLines.forEach(line => counts.set(keyOf(line), (counts.get(keyOf(line)) || 0) + 1));

  const minPages = Math.max(3, Math.ceil(pageCount / 4));
  edgeLines.forEach(line => { if (counts.get(keyOf(line)) >= minPages) line.layout = false; });
}

// Splits blocks into sentences; sentences too long to pack flexibly are split at line breaks, then between words
function toAtoms(blocks, maxAtomChars, charsPerToken) {
  const atoms = [];
  const addAtom = (text, boundary) => {
    atoms.push({ text, boundary, tokens: estimateTokens(text, charsPerToken) + 1 }); // +1 for the joiner
  };

  for (const block of blocks) {
    block.lines.join('\n').split(SENTENCE_BREAK).forEach((sentence, s) => {
      const boundary = s === 0 ? block.boundary : 'sentence';
      if (sentence.length <= maxAtomChars) {
        addAtom(sentence, boundary);
        return;
      }
      packParts(sentence.split('\n'), '\n', maxAtomChars).forEach((group, g) => {
        const pieces = group.length <= maxAtomChars ? [group] : packParts(
          group.split(/\s+/).filter(Boolean).flatMap(word => sliceText(word, maxAtomChars)), ' ', maxAtomChars);
        pieces.forEach((piece, w) => addAtom(piece, w > 0 ? 'word' : g > 0 ? 'line' : boundary));
      });
    });
  }
  return atoms;
}

// For each boundary, how sharply the topic changes across it: embeddings of the sentences just before and
// just after are compared, and the distances are ranked so 0 is the smoothest transition and 1 the sharpest
async function topicShiftScores(atoms, { url, model, windowSize = 3, batchSize = 32, timeout }) {
  const vectors = [];
  for (let i = 0; i < atoms.length; i += batchSize) {
    const input = atoms.slice(i, i + batchSize).map(atom => atom.text);
    const response = await axios.post(url, { model, input }, { timeout });
    vectors.push(...response.data.embeddings);
  }

  const distances = atoms.map((_, i) => i === 0 ? 0 : 1 - cosineSimilarity(
    sumVectors(vectors.slice(Math.max(0, i - windowSize), i)),
    sumVectors(vectors.slice(i, i + windowSize))
  ));

  const ranked = distances.map((distance, i) => ({ distance, i })).slice(1).sort((a, b) => a.distance - b.distance);
  const scores = new Array(atoms.length).fill(0);
  ranked.forEach(({ i }, rank) => { scores[i] = rank / Math.max(1, ranked.length - 1); });
  return scores;
}

// Fills chunks up to maxTokens, then cuts at the best-scoring boundary that keeps the chunk at least minFill full
function pack(atoms, scores, { maxTokens, overlapTokens, minFill }) {
  const chunks = [];
  let start = 0;
  while (start < atoms.length) {
    let end = start;
    let tokens = atoms[start].tokens;
    while (end + 1 < atoms.length && tokens + atoms[end + 1].tokens <= maxTokens) {
      tokens += atoms[++end].tokens;
    }

    // The last chunk takes everything left; otherwise pick the strongest boundary (the latest one on ties)
    let cut = end;
    if (end + 1 < atoms.length) {
      let filled = 0;
      let best = -Infinity;
      for (let k = start; k <= end; k++) {
        filled += atoms[k].tokens;
        if (filled >= minFill * maxTokens && scores[k + 1] >= best) {
          best = scores[k + 1];
          cut = k;
        }
      }
    }

    const chunkAtoms = atoms.slice(start, cut + 1);
    chunks.push({
      text: chunkAtoms.map((atom, i) => (i > 0 ? BOUNDARIES[atom.boundary].joiner : '') + atom.text).join(''),
      tokens: chunkAtoms.reduce((sum, atom) => sum + atom.tokens, 0),
      endsAt: cut + 1 < atoms.length ? atoms[cut + 1].boundary : 'end'
    });
    if (cut + 1 === atoms.length) break;

    // Start the next chunk with the tail of this one, without reaching back across a section start
    let next = cut + 1;
    let repeated = 0;
    while (next - 1 > start && atoms[next].boundary !== 'section' && repeated + atoms[next - 1].tokens <= overlapTokens) {
      repeated += atoms[--next].tokens;
    }
    start = next;
  }
  return chunks;
}

// Groups consecutive texts to fit in maxTokens, aiming for equal group sizes so every part of the document is
// condensed equally. Every group except possibly the last has at least two texts, so repeatedly summarizing
// the groups always shrinks the list.
function groupByTokens(texts, maxTokens, charsPerToken) {
  const sizes = texts.map(text => estimateTokens(text, charsPerToken) + 1);
  const total = sizes.reduce((sum, size) => sum + size, 0);
  const target = total / Math.ceil(total / maxTokens);

  const groups = [];
  let group = [];
  let tokens = 0;
  const closeGroup = () => {
    groups.push(group);
    group = [];
    tokens = 0;
  };
  texts.forEach((text, i) => {
    if (group.length >= 2 && tokens + sizes[i] > maxTokens) closeGroup();
    group.push(text);
    tokens += sizes[i];
    if (group.length >= 2 && tokens >= target) closeGroup();
  });
  if (group.length) groups.push(group);
  return groups;
}

// Greedily joins parts into pieces of at most maxChars (a single part longer than that stays whole)
function packParts(parts, separator, maxChars) {
  const pieces = [];
  let current = '';
  for (const part of parts) {
    if (current && current.length + separator.length + part.length > maxChars) {
      pieces.push(current);
      current = part;
    } else {
      current = current ? current + separator + part : part;
    }
  }
  if (current) pieces.push(current);
  return pieces;
}

const sliceText = (text, size) =>
  Array.from({ length: Math.ceil(text.length / size) }, (_, i) => text.slice(i * size, (i + 1) * size));

function sumVectors(vectors) {
  const sum = new Array(vectors[0].length).fill(0);
  for (const vector of vectors) vector.forEach((value, d) => { sum[d] += value; });
  return sum;
}

function cosineSimilarity(a, b) {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let d = 0; d < a.length; d++) {
    dot += a[d] * b[d];
    normA += a[d] * a[d];
    normB += b[d] * b[d];
  }
  return dot / (Math.sqrt(normA * normB) || 1);
}

module.exports = { chunkDocument, groupByTokens, estimateTokens };
