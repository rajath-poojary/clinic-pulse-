const test = require('node:test')
const assert = require('node:assert/strict')
const ExcelJS = require('exceljs')
const { buildResetReportWorkbook } = require('./reportWorkbook')

test('reset workbook keeps phone text and clinic-local times readable', async () => {
  const report = {
    date: '2026-12-27',
    summary: {
      totalCheckIns: 1,
      completed: 0,
      skipped: 0,
      cancelled: 0,
      waiting: 1,
      called: 0,
      active: 1,
      walkIns: 0,
      priorityPatients: 0,
      averageWaitMinutes: null,
      averageVisitMinutes: null,
      busiestHour: 18
    },
    tokens: [{
      batchNumber: 3,
      number: 7,
      name: 'Clinic patient',
      phone: '09912345678',
      status: 'waiting',
      priority: false,
      walkIn: false,
      checkedInAt: '2026-12-27 18:27:09',
      calledAt: null,
      finishedAt: null,
      waitMinutes: null,
      visitMinutes: null
    }]
  }

  const buffer = await buildResetReportWorkbook(report, 'Asia/Kolkata')
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(Buffer.from(buffer))
  const summary = workbook.getWorksheet('Summary')
  const tokens = workbook.getWorksheet('Tokens')

  assert.equal(workbook.views[0].activeTab, 1)
  assert.equal(summary.getCell('B3').value, 'Asia/Kolkata')
  assert.equal(summary.getCell('A16').value, 'Patient records')
  assert.equal(tokens.getCell('A2').value, 'Batch')
  assert.equal(tokens.getCell('D3').value, '09912345678')
  assert.equal(tokens.getCell('D3').type, ExcelJS.ValueType.String)
  assert.equal(tokens.getCell('H2').value, 'Checked in (Asia/Kolkata)')
  assert.equal(tokens.getCell('H3').value, '2026-12-27 18:27:09')
  assert.equal(tokens.getColumn(4).width, 18)
  assert.equal(tokens.getColumn(8).width, 24)
})
