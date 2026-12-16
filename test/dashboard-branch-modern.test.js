const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const dashboardRouter = require('../src/routes/dashboard');
const appHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.html'), 'utf8');
const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
const dashboardJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'dashboard.js'), 'utf8');

test('parseDashboardBranch normalizes all, general/none, and numeric branch IDs safely', () => {
  assert.deepEqual(dashboardRouter.parseDashboardBranch(), { key: 'all', clause: '', params: [] });
  assert.deepEqual(dashboardRouter.parseDashboardBranch('all'), { key: 'all', clause: '', params: [] });
  assert.equal(dashboardRouter.parseDashboardBranch('general').key, 'general');
  assert.match(dashboardRouter.parseDashboardBranch('general').clause, /IS NULL/);
  assert.equal(dashboardRouter.parseDashboardBranch('none').key, 'general');

  const branch7 = dashboardRouter.parseDashboardBranch('7');
  assert.equal(branch7.key, '7');
  assert.deepEqual(branch7.params, [7]);
  assert.match(branch7.clause, /= \$1/);

  assert.deepEqual(dashboardRouter.parseDashboardBranch('invalid;DROP'), { key: 'all', clause: '', params: [] });
});

test('Dashboard UI includes branch filter, modern chart mode switcher, Top 5 ranking list, branch comparison and payment mix', () => {
  assert.match(appHtml, /id="dashboardBranchFilter"/);
  assert.match(appHtml, /id="dashboardScopePill"/);
  assert.match(appHtml, /id="dashboardChartMode"/);
  assert.match(appHtml, /id="dashboardTopList"/);
  assert.match(appHtml, /id="dashboardBranchesCard"/);
  assert.match(appHtml, /id="dashboardPaymentsCard"/);
  assert.match(dashboardJs, /branchComparison/);
  assert.match(dashboardJs, /paymentMix/);
  assert.match(dashboardJs, /peakBucket/);
  assert.match(appJs, /params\.set\('branch',\s*DASHBOARD_BRANCH\)/);
  assert.match(appJs, /recentParams\.set\('branchId'/);
  assert.match(appJs, /renderDashboardInsights/);
});
