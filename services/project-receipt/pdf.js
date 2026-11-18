'use strict';
const { PDFDocument } = require('pdfkit');
const money = value => {
  const cents = BigInt(value);
  return `R$ ${new Intl.NumberFormat('pt-BR').format(cents / 100n)},${String(cents % 100n).padStart(2, '0')}`;
};
const date = value => /^\d{4}-\d{2}-\d{2}$/.test(value || '') ? value.split('-').reverse().join('/') : '';
const clean = value => String(value ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').trim();

// Render only the immutable snapshot recorded with the confirmed payment.
function renderReceipt(receipt) {
  if (!receipt?.id || !receipt.number || !receipt.issuer?.cnpj || !receipt.customer?.company_name ||
      !['entry', 'balance'].includes(receipt.installment) || !date(receipt.paid_on) ||
      !['amount_cents', 'total_cents', 'remaining_cents'].every(key => Number.isSafeInteger(receipt[key]) && receipt[key] >= 0) ||
      receipt.amount_cents <= 0 || receipt.amount_cents > receipt.total_cents) throw new Error('INVALID_RECEIPT');
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 48, bufferPages: true, info: {
      Title: `Recibo ${clean(receipt.number)}`, Author: clean(receipt.issuer.brand),
      Subject: 'Recebimento de serviço de implementação', CreationDate: new Date(receipt.issued_at)
    } });
    const chunks = [];
    doc.on('data', chunk => chunks.push(chunk));
    doc.on('error', reject);
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    const width = doc.page.width - 96, ink = '#192B3A', muted = '#536675', accent = '#B7E4D3';
    const write = (value, size = 10, bold = false, color = ink, options = {}) => {
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size).fillColor(color).text(clean(value), { width, lineGap: 3, ...options });
    };
    const label = text => { doc.moveDown(0.8); write(text.toUpperCase(), 8, true, muted, { characterSpacing: 1 }); doc.moveDown(0.3); };
    doc.rect(0, 0, doc.page.width, 12).fill(accent);
    write(receipt.issuer.brand, 32, true);
    doc.moveDown(0.5);
    write('Recibo de pagamento', 22, true);
    write(receipt.installment === 'entry' ? 'Entrada de 50% - implementação' : 'Parcela final de 50% - implementação', 11, false, muted);
    doc.moveDown(0.6);
    write(`Nº ${receipt.number}  |  Recebido em ${date(receipt.paid_on)}`, 10);
    label('Prestador do serviço');
    write(receipt.issuer.legal_name, 11, true);
    write(`CNPJ: ${receipt.issuer.cnpj}`);
    write(`${receipt.issuer.address} - CEP ${receipt.issuer.postal_code}`);
    label('Cliente');
    write(receipt.customer.company_name, 12, true);
    if (receipt.customer.email) write(`E-mail: ${receipt.customer.email}`);
    if (receipt.customer.phone) write(`Contato: ${receipt.customer.phone}`);
    label('Serviço');
    write(receipt.service, 11, true);
    doc.moveDown(0.6);
    write(`Recebemos de ${receipt.customer.company_name} a quantia de ${money(receipt.amount_cents)}, referente à ${receipt.installment === 'entry' ? 'entrada' : 'parcela final'} do serviço descrito neste recibo.`, 11);
    doc.moveDown(1);
    const rows = [
      ['Valor total contratado', money(receipt.total_cents)],
      ['Valor recebido neste pagamento', money(receipt.amount_cents)],
      ['Saldo restante após este pagamento', money(receipt.remaining_cents)]
    ];
    for (const [title, value] of rows) {
      if (doc.y > doc.page.height - 110) doc.addPage();
      const y = doc.y;
      doc.roundedRect(48, y - 4, width, 33, 4).fill(title.startsWith('Valor recebido') ? '#E7F4EF' : '#F3F6F8');
      doc.x = 60; doc.y = y + 5;
      write(title, 10, false, ink, { width: width - 170 });
      doc.font('Helvetica-Bold').fontSize(12).fillColor(ink).text(value, 48 + width - 165, y + 4, { width: 153, align: 'right' });
      doc.x = 48; doc.y = y + 39;
    }
    doc.moveDown(0.5);
    if (receipt.remaining_cents > 0) write(`Vencimento combinado do saldo: ${date(receipt.balance_due_date)}`, 10, true);
    if (receipt.method) write(`Forma de pagamento: ${receipt.method}`, 10);
    doc.moveDown(1);
    write('Este recibo comprova somente o valor recebido acima. A situação das etapas do projeto é acompanhada separadamente.', 9, false, muted);
    const range = doc.bufferedPageRange();
    for (let i = 0; i < range.count; i++) {
      doc.switchToPage(range.start + i);
      const bottom = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      doc.font('Helvetica').fontSize(8).fillColor(muted).text(`ZAMA  |  ${receipt.number}  |  ${i + 1}/${range.count}`, 48, doc.page.height - 35, { width, align: 'center', lineBreak: false });
      doc.page.margins.bottom = bottom;
    }
    doc.end();
  });
}
module.exports = { renderReceipt };
