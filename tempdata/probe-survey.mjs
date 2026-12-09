import fs from 'node:fs';

const s = fs.readFileSync('C:/Users/linmeng/.hindsight/coding-agents/dist/index.js', 'utf8');

let i = s.indexOf('function resolveAgentBin');
console.log('=== resolveAgentBin ===');
console.log(s.slice(i, i + 900));

i = s.indexOf('function buildSurveyPlan');
const seg = s.slice(i, i + 3000);
const cases = seg.match(/case "[a-z-]+"/g) || [];
console.log('\n=== buildSurveyPlan cases ===');
console.log(cases.join(', '));

const hasCopilot = seg.includes('"copilot-cli"') || seg.includes("'copilot-cli'");
console.log('\ncopilot-cli present in buildSurveyPlan:', hasCopilot);
