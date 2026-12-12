// Synthetic data for the December parser format. Read as text only.
const date="2026-12-10T00:00:00.000Z",$version="2026.12.10",$team="RoboDojo Team";
const order={dimension:"average",metric:"score"},rank={displayRank:$i+1};
const methods={"Pi-05":"vla",North:"wam",South:"il",West:"vla-wam",Alpha:"agent-vla",Beta:"agent-wam","Trial-A":"agent"};
const rules={"Trial-A":[{title:"Input",description:"Missing \"view\"",remediation:"Supply a view",evidence:"Log"},{title:"Timing",description:"No clock",evidence:"Trace"}]};
const names={Alpha:"Sample A²",Beta:"Sample B"},excluded=new Set(Object.keys(rules));function alias($x){return names[$x]??$x}
const sim=[{model:"Pi-05",generalizationStd:o(5,2),average:o(11.44,6.93)},{model:"Trial-A",average:o(99,99)},{model:"West",average:o(.21,0)},{model:"South",average:o(48.4,12)},{model:"North",average:o(48.4,23)},{model:"Beta",generalizationStd:o(10,1),generalizationRand:o(10,1),precision:o(8,1),longHorizon:o(6,1),memory:o(4,1),open:o(100,100),average:o(90,90)},{model:"Alpha",generalizationStd:o(20,4),generalizationRand:o(10,8),precision:o(10,2),longHorizon:o(6,3),memory:o(5,5),open:o(0,0),average:o(1,1)}];
const real=[{model:"Pi-05",score:229/10,successRate:12.8,arxX5:o(27.7,13.3),piper:null},{model:"North",score:25,successRate:15,arxX5:o(25,15)}];
const ids={"Pi-05":"pi",Alpha:"a"},lookup=(()=>{const out={};for(const[k,v]of Object.entries(ids))out[v]=k;return out})();
const taskScores=JSON.parse('{"pi":{"arrange_largest_number":{"score":5.13,"successRate":1.33}},"a":{"stack":{"score":3,"successRate":2}}}');
const physical={pi:{stack:{score:9/2,successRate:.5},carry:{score:0,successRate:0}}};
