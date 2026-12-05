"""Replay the frozen ablation with Python 3 and Node, without a model account or npm install."""
import hashlib
import json
from pathlib import Path
from statistics import median
import subprocess
from zipfile import ZipFile

HERE = Path(__file__).resolve().parent
VM = """
const {readFileSync} = require('node:fs')
const vm = require('node:vm')
const {probes, modules} = JSON.parse(readFileSync(0, 'utf8'))
const scores = modules.map(source => {
  const context = vm.createContext(Object.create(null), {codeGeneration: {strings: false, wasm: false}})
  const app = 'const module={exports:{}};(function(module,exports){\\n' + source + '\\n})(module,module.exports);\\n'
  vm.runInContext(app + probes, context, {timeout: 5000})
  return context.probeResults
})
process.stdout.write(JSON.stringify(scores))
"""


def sha(content):
    return hashlib.sha256(content).hexdigest()


def check(actual, expected, description):
    if actual != expected:
        raise ValueError(f'{description}: expected {expected}, got {actual}')


def main():
    public = json.loads((HERE / 'scorecard.json').read_bytes())
    archive = HERE / public['evidence']
    check(sha(archive.read_bytes()), public['evidenceSHA256'], 'evidence archive')
    with ZipFile(archive) as evidence:
        def read(name):
            return json.loads(evidence.read(name))

        registered = read('results/registration.json')
        for file, key in [('protocol.json', 'protocolSHA256'), ('probes.cjs', 'probeSHA256'),
                          ('build-score.cjs', 'buildSHA256'), ('run.py', 'runnerSHA256')]:
            check(sha(evidence.read('experiment/' + file)), registered[key], file)
        key = evidence.read('results/assignment-key.json')
        check(sha(key), registered['sealedAssignmentSHA256'], 'assignment key')
        grades = evidence.read('results/blind-grades.json')
        check(sha(grades), read('results/grade-seal.json')['sha256'], 'blind grade seal')
        judge = {g['sample']: [g['maintainable'], g['interactive']] for g in json.loads(grades)['grades']}
        assignments = json.loads(key)
        records = read('results/scorecard.json')['runs']
        check(len(records), 9, 'replicates')
        check(len(assignments), len(records), 'assignments')
        verified = read('results/verification.json')
        artifacts = {a['sample']: a for a in verified['artifacts']}
        modules = [evidence.read('results/baseline.cjs').decode()]
        for record, assignment in zip(records, assignments):
            check({k: record[k] for k in assignment}, assignment, 'revealed sample')
            sample = record['candidate']
            path = 'results/artifacts/' + sample
            source = evidence.read(path + '/module.cjs')
            check(sha(source), artifacts[sample]['moduleSHA256'], sample)
            check(sha(evidence.read(path + '/change.diff')), artifacts[sample]['patchSHA256'], sample)
            modules.append(source.decode())
        final = evidence.read('results/final-matcher.cjs')
        check(sha(final), verified['productionModuleSHA256'], 'production artifact')
        modules.append(final.decode())
        payload = {'probes': evidence.read('experiment/probes.cjs').decode(), 'modules': modules}
        scored = json.loads(subprocess.check_output(['node', '-e', VM], input=json.dumps(payload).encode(), timeout=65))
        check(scored[0], registered['baseline'], 'baseline probes')
        check(scored[-1], [1] * 8, 'production probes')
        samples = {condition: [] for condition in 'ABC'}
        for record, bits in zip(records, scored[1:-1]):
            sample, condition = record['candidate'], record['condition']
            check(bits, record['probes'], sample + ' probes')
            check(judge[sample], record['judge'], sample + ' judge')
            total = sum(bits) + sum(judge[sample])
            check(total, record['total'], sample + ' total')
            samples[condition].append(total)
        winner = 'C'
        for condition in 'BA':
            if median(samples[condition]) >= median(samples[winner]) + 2:
                winner = condition
        for condition, scores in samples.items():
            check(len(scores), 3, condition + ' replicates')
            check(scores, public['conditions'][condition]['scores'], condition + ' scores')
            check(median(scores), public['conditions'][condition]['median'], condition + ' median')
        check(winner, public['selected'], 'prune decision')
        print(f'{samples}\nSelected {winner}\nBaseline {sum(scored[0])}/8\nProduction {sum(scored[-1])}/8')


if __name__ == '__main__':
    main()
