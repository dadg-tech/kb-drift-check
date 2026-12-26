import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { doctorScripts, inspectNpm } from '../src/npm.mjs';

test('scope resolution and doctor warnings', () => {
  const index = new Map([['.', { workspaces: ['packages/*'] }],
    ['packages/api',{name:'@app/api'}], ['packages/web',{scripts:{test:'exit 1'}}]]);
  for (const command of ['npm -w @app/api run test','cd packages/api && npm run test','npm run test --workspace=packages/api']) {
    assert.equal(inspectNpm(command,'AGENTS.md',index).status,'invalid');
  }
  assert.equal(inspectNpm('npm run --silent','packages/web/AGENTS.md',index).status,'unknown');
  assert.equal(inspectNpm('cd missing && npm run test','AGENTS.md',index).status,'unknown');
  assert.equal(inspectNpm('npm run test -w $NAME','AGENTS.md',index).status,'unknown');
  assert.equal(inspectNpm('npm run test','packages/web/AGENTS.md',index).status,'valid');
  const report = {tool:'agents-doctor',schemaVersion:'1.0.0',findings:[{ruleId:'commands.mentioned_command_missing',
    details:{scriptName:'test',reason:'scope_ambiguous'},file:'AGENTS.md',line:2}]};
  assert.equal(doctorScripts(report)[0].status,'unknown');
});

test('run composite shell without secrets or a vault, replay and distinguish failure', t => {
  const dir = mkdtempSync(tmpdir() + '/dc-');
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  const git = (...args) => execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.org','-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null',...args],{cwd:dir});
  git('init','-q');
  mkdirSync(dir+'/api');
  mkdirSync(dir+'/web');
  writeFileSync(dir+'/package.json','{"workspaces":["api","web"]}');
  for (const pkg of ['api','web']) writeFileSync(dir+'/'+pkg+'/package.json','{"scripts":{"test:contract":"touch sentinel"}}');
  writeFileSync(dir+'/AGENTS.md','\n```sh\nnpm run test:contract --workspace api\n```\n`missing.md`');
  git('add','.');
  git('commit','-qm','base');
  writeFileSync(dir+'/api/package.json','{}');
  git('commit','-qam','remove script');
  const root = fileURLToPath(new URL('../',import.meta.url));
  const script = readFileSync(root+'action.yml','utf8').split('      run: |\n')[1].replace(/^        /gm,'');
  const run = (base,strict,eventHead) => {
    writeFileSync(dir+'/out','');
    const result = spawnSync('bash',['-c',script],{cwd:dir,encoding:'utf8',env:{
      PATH:process.env.PATH,GITHUB_ACTION_PATH:root,GITHUB_OUTPUT:dir+'/out',GITHUB_STEP_SUMMARY:dir+'/summary',
      RUNNER_TEMP:dir,KB_DRIFT_INSTRUCTIONS:'true',KB_DRIFT_NEW_ONLY:'true',KB_DRIFT_EVENT_HEAD:eventHead,KB_DRIFT_EVENT_BASE:base,KB_DRIFT_STRICT:strict,
    }});
    assert.equal(result.stdout,'');
    const report = JSON.parse(readFileSync(readFileSync(dir+'/out','utf8').trim().slice(7)));
    assert.equal(result.status,report.exitCode);
    return report;
  };
  const report = run('HEAD^','false');
  assert.deepEqual(run('HEAD^','false'),report);
  assert.equal(report.exitCode,0);
  assert.equal(report.findings.length,1);
  assert.equal(report.findings[0].source.line,3);
  assert.equal(report.findings[0].evidence.path,'api/package.json');
  assert.equal(run('HEAD^','true').exitCode,1);
  assert.equal(run('missing','true').exitCode,2);
  assert.ok(!existsSync(dir+'/api/sentinel'));
  const fork = git('rev-parse','HEAD^').toString().trim();
  const pr = git('rev-parse','HEAD').toString().trim();
  git('checkout','-q','--detach',fork);
  writeFileSync(dir+'/missing.md','fixed upstream');
  git('add','missing.md');
  git('commit','-qm','unrelated upstream fix');
  const diverged = run('HEAD','true',pr);
  assert.equal(diverged.base,fork);
  assert.equal(diverged.findings.length,1);
  assert.match(readFileSync(dir+'/summary','utf8'),/New violations: 1/);
});

test('existing subdirectories use their parent manifest and npm defaults', async ()=>{
  const {packageIndex}=await import('../src/npm.mjs');
  const index=packageIndex(new Map([['package.json',{mode:'100644'}],['src',{mode:'040000'}],
    ['server.js',{mode:'100644'}]]),()=>'{}');
  assert.equal(inspectNpm('cd src && npm run lint','AGENTS.md',index).status,'invalid');
  for (const name of ['env','start']) assert.equal(inspectNpm('npm run '+name,'AGENTS.md',index).status,'valid');
});
