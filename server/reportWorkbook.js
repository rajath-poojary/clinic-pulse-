const ExcelJS = require('exceljs')

async function buildResetReportWorkbook(report, timezone) {
  const workbook = new ExcelJS.Workbook()
  workbook.creator = 'Pulse Clinic'
  workbook.subject = 'Queue batch report'

  const summary = workbook.addWorksheet('Summary')
  summary.columns = [{ width: 28 }, { width: 24 }]
  summary.mergeCells('A1:B1')
  summary.getCell('A1').value = 'Pulse Clinic — Queue report'
  summary.getCell('A1').font = { bold: true, size: 16, color: { argb: 'FF20352C' } }
  summary.getRow(1).height = 28
  const summaryRows = [
    ['Clinic day', report.date],
    ['Clinic timezone', timezone],
    ['Total check-ins', report.summary.totalCheckIns],
    ['Completed', report.summary.completed],
    ['Skipped', report.summary.skipped],
    ['Cancelled', report.summary.cancelled],
    ['Waiting', report.summary.waiting],
    ['Called', report.summary.called],
    ['Still waiting or called', report.summary.active],
    ['Walk-ins', report.summary.walkIns],
    ['Priority patients', report.summary.priorityPatients],
    ['Average wait (minutes)', report.summary.averageWaitMinutes ?? 'No data'],
    ['Average visit (minutes)', report.summary.averageVisitMinutes ?? 'No data'],
    ['Busiest hour', report.summary.busiestHour == null
      ? 'No data'
      : `${String(report.summary.busiestHour).padStart(2, '0')}:00`]
  ]
  for (const [label, value] of summaryRows) {
    const row = summary.addRow([label, value])
    row.getCell(1).font = { bold: true, color: { argb: 'FF526257' } }
  }

  const tokens = workbook.addWorksheet('Tokens', { views: [{ state: 'frozen', ySplit: 2 }] })
  const columns = [
    { header: 'Batch', key: 'batchNumber', width: 9 },
    { header: 'Token', key: 'number', width: 9 },
    { header: 'Patient', key: 'name', width: 24 },
    { header: 'Phone', key: 'phone', width: 18, style: { numFmt: '@' } },
    { header: 'Status', key: 'status', width: 14 },
    { header: 'Priority', key: 'priority', width: 10 },
    { header: 'Walk-in', key: 'walkIn', width: 10 },
    { header: `Checked in (${timezone})`, key: 'checkedInAt', width: 24 },
    { header: `Called (${timezone})`, key: 'calledAt', width: 24 },
    { header: `Finished (${timezone})`, key: 'finishedAt', width: 24 },
    { header: 'Wait (min)', key: 'waitMinutes', width: 12, style: { numFmt: '0.0' } },
    { header: 'Visit (min)', key: 'visitMinutes', width: 12, style: { numFmt: '0.0' } }
  ]
  tokens.columns = columns.map(({ header, ...column }) => column)
  tokens.addRow([`Queue batch — ${report.date} (${timezone})`])
  tokens.mergeCells(1, 1, 1, columns.length)
  tokens.getCell('A1').font = { bold: true, size: 14, color: { argb: 'FF20352C' } }
  tokens.getRow(1).height = 25
  const header = tokens.addRow(columns.map(column => column.header))
  header.height = 28
  header.eachCell(cell => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } }
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF34483D' } }
    cell.alignment = { vertical: 'middle', wrapText: true }
  })
  tokens.autoFilter = { from: 'A2', to: `L${Math.max(2, report.tokens.length + 2)}` }
  for (const token of report.tokens) {
    tokens.addRow({
      batchNumber: token.batchNumber,
      number: token.number,
      name: token.name,
      phone: token.phone == null ? '' : String(token.phone),
      status: token.status,
      priority: token.priority ? 'Yes' : 'No',
      walkIn: token.walkIn ? 'Yes' : 'No',
      checkedInAt: token.checkedInAt,
      calledAt: token.calledAt,
      finishedAt: token.finishedAt,
      waitMinutes: token.waitMinutes,
      visitMinutes: token.visitMinutes
    })
  }
  summary.addRow(['Patient records', 'Open the Tokens sheet for names and phone numbers'])
  workbook.views = [{ activeTab: 1, firstSheet: 0, visibility: 'visible' }]
  return workbook.xlsx.writeBuffer()
}

module.exports = { buildResetReportWorkbook }
