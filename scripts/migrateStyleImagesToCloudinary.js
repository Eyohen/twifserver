'use strict';

// Moves the style pictures kept inside order sheets onto Cloudinary, leaving each
// order sheet with only the picture's link (as style videos already are).
//
//   node scripts/migrateStyleImagesToCloudinary.js            counts what would move; changes nothing
//   node scripts/migrateStyleImagesToCloudinary.js --apply    uploads and saves
//
// Safe to repeat: a picture already on Cloudinary is skipped. A picture that
// fails to upload stays where it is. An order is saved only after all of its
// pictures have uploaded, and only its pictures change. Back up the database first.

const db = require('../models');
const { offloadStyleImages, IMAGE_DATA_URI } = require('../utils/styleImageOffload');

const apply = process.argv.includes('--apply');

const picturesIn = (sheet) => [
  ...(Array.isArray(sheet?.styleImages) ? sheet.styleImages : []),
  ...(Array.isArray(sheet?.items) ? sheet.items.flatMap((item) => (Array.isArray(item?.styleImages) ? item.styleImages : [])) : []),
].filter((image) => image && typeof image.dataUrl === 'string' && IMAGE_DATA_URI.test(image.dataUrl));

(async () => {
  const [rows] = await db.sequelize.query(
    `SELECT "id", "invoiceNumber" FROM "SentInvoices"
      WHERE ("payload"->'orderSheet') IS NOT NULL AND ("payload"::text LIKE '%"dataUrl"%')`
  );
  let orders = 0; let pictures = 0; let bytes = 0; let moved = 0; let failed = 0;
  for (const { id, invoiceNumber } of rows) {
    const invoice = await db.SentInvoice.findByPk(id);
    const sheet = invoice?.payload?.orderSheet;
    const found = picturesIn(sheet);
    if (!found.length) continue;
    orders += 1; pictures += found.length;
    bytes += found.reduce((sum, image) => sum + image.dataUrl.length, 0);
    if (!apply) continue;
    const next = await offloadStyleImages(sheet);
    const left = picturesIn(next).length;
    moved += found.length - left; failed += left;
    // Only a sheet that lost no picture is saved; one with a failure is left whole for another run.
    if (left) { console.warn(`${invoiceNumber}: ${left} picture(s) could not be uploaded; the order was left as it was`); continue; }
    await invoice.update({ payload: { ...invoice.payload, orderSheet: next } });
  }
  console.log(`${apply ? 'Moved' : 'Would move'} ${pictures} picture(s) on ${orders} order(s), about ${(bytes / 1048576).toFixed(1)} MB.`);
  if (apply) console.log(`Uploaded ${moved}; ${failed} left as they were.`);
  if (!apply) console.log('Nothing was changed. Run again with --apply to move them.');
  await db.sequelize.close();
})().catch((error) => { console.error(error); process.exit(1); });
