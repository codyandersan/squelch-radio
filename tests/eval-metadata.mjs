/**
 * Pure Node ESM evaluation harness for classifyBroadcast().
 * Zero external dependencies.
 *
 * Prints:
 *  - Dual-mode results: COLD (artworkStatus: 'none') vs FIXTURE (corpus artworkStatus)
 *  - 5x5 confusion matrix across ['song', 'show', 'ad', 'talk', 'live']
 *  - Per-class Precision / Recall / F1 and Macro-F1
 *  - Slice breakdown and mismatch list
 */

import { readFileSync } from 'node:fs';
import { classifyBroadcast } from '../src/utils/textClean.js';

const CLASSES = ['song', 'show', 'ad', 'talk', 'live'];

function evaluate(corpus, { cold = false } = {}) {
  const matrix = Object.fromEntries(
    CLASSES.map((actual) => [actual, Object.fromEntries(CLASSES.map((pred) => [pred, 0]))]),
  );
  const slices = new Map();
  const mismatches = [];

  for (const item of corpus) {
    const input = cold ? { ...item.input, artworkStatus: 'none' } : item.input;
    const res = classifyBroadcast(input);
    const actual = item.expectedKind;
    const pred = res.kind;

    if (matrix[actual] && pred in matrix[actual]) {
      matrix[actual][pred] += 1;
    }

    const sliceName = item.slice || 'default';
    if (!slices.has(sliceName)) {
      slices.set(sliceName, { total: 0, correct: 0 });
    }
    const s = slices.get(sliceName);
    s.total += 1;
    if (pred === actual) {
      s.correct += 1;
    } else {
      mismatches.push({
        name: item.name,
        slice: sliceName,
        expected: actual,
        predicted: pred,
        reason: res.reason,
        raw: item.input.raw,
      });
    }
  }

  let correct = 0;
  const total = corpus.length;
  const perClass = {};
  let f1Sum = 0;

  for (const cls of CLASSES) {
    const tp = matrix[cls][cls];
    correct += tp;
    const fp = CLASSES.reduce((sum, other) => sum + (other === cls ? 0 : matrix[other][cls]), 0);
    const fn = CLASSES.reduce((sum, other) => sum + (other === cls ? 0 : matrix[cls][other]), 0);
    const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
    const recall = tp + fn > 0 ? tp / (tp + fn) : 0;
    const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
    perClass[cls] = { tp, fp, fn, precision, recall, f1 };
    f1Sum += f1;
  }

  const accuracy = total > 0 ? correct / total : 0;
  const macroF1 = f1Sum / CLASSES.length;

  return { total, correct, accuracy, macroF1, matrix, perClass, slices, mismatches };
}

function fmtPct(v) {
  return `${(v * 100).toFixed(1).padStart(5)}%`;
}

function printReport(label, report) {
  console.log(`\n=== ${label} (${report.correct}/${report.total} = ${fmtPct(report.accuracy).trim()}, Macro-F1 = ${fmtPct(report.macroF1).trim()}) ===`);

  // 5x5 confusion matrix
  console.log('\nConfusion Matrix (rows=actual, cols=predicted):');
  console.log('        ' + CLASSES.map((c) => c.padStart(6)).join(''));
  for (const actual of CLASSES) {
    const row = CLASSES.map((pred) => String(report.matrix[actual][pred]).padStart(6)).join('');
    console.log(actual.padEnd(8) + row);
  }

  // Per-class P / R / F1
  console.log('\nPer-class metrics:');
  console.log('Class     Prec    Rec     F1    TP   FP   FN');
  for (const cls of CLASSES) {
    const m = report.perClass[cls];
    console.log(
      `${cls.padEnd(8)} ${fmtPct(m.precision)}  ${fmtPct(m.recall)}  ${fmtPct(m.f1)}  ${String(m.tp).padStart(3)}  ${String(m.fp).padStart(3)}  ${String(m.fn).padStart(3)}`,
    );
  }

  // Slice breakdown
  console.log('\nSlice breakdown:');
  for (const [slice, stats] of [...report.slices.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const acc = stats.total > 0 ? stats.correct / stats.total : 0;
    console.log(`  ${slice.padEnd(14)} ${String(stats.correct).padStart(2)}/${String(stats.total).padEnd(2)}  ${fmtPct(acc)}`);
  }

  // Mismatches
  if (report.mismatches.length > 0) {
    console.log(`\nMismatches (${report.mismatches.length}):`);
    for (const m of report.mismatches) {
      console.log(`  [${m.slice}] ${m.name}: expected=${m.expected} got=${m.predicted} (${m.reason})`);
    }
  } else {
    console.log('\nMismatches: none');
  }
}

const corpusPath = new URL('./eval-corpus.json', import.meta.url);
const corpus = JSON.parse(readFileSync(corpusPath, 'utf8'));

console.log(`Loaded ${corpus.length} labeled eval cases from tests/eval-corpus.json`);
const coldReport = evaluate(corpus, { cold: true });
const fixtureReport = evaluate(corpus, { cold: false });

printReport('COLD (artworkStatus="none")', coldReport);
printReport('FIXTURE (corpus artworkStatus)', fixtureReport);
