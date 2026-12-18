'use strict';

const cloudinaryService = require('../services/cloudinary.service');

// Style pictures are kept on Cloudinary and the order sheet keeps only their link,
// the way style videos already are, so an order sheet stays small however many
// pictures it has. A picture that cannot be uploaded (Cloudinary unreachable or not
// configured) is left as it came rather than lost. STYLE_IMAGES_TO_CLOUDINARY=false
// switches this off, which is what a test or local copy uses.
const STYLE_IMAGE_FOLDER = 'twif/order-sheet-images';
const IMAGE_DATA_URI = /^data:image\/(png|jpe?g|webp|gif|heic|heif|avif);base64,/i;
// A picture's link is shown in the page and opened from it, so only a Cloudinary
// https link is accepted; anything else a caller sends is dropped from the picture.
const isCloudinaryUrl = (value) => {
  try {
    const url = new URL(String(value));
    return url.protocol === 'https:' && !url.username && !url.password && url.hostname.toLowerCase() === 'res.cloudinary.com';
  } catch {
    return false;
  }
};
const withSafePictureUrls = (sheet) => {
  const clean = (list) => (Array.isArray(list)
    ? list.map((image) => {
      if (!image || typeof image !== 'object' || image.url === undefined || isCloudinaryUrl(image.url)) return image;
      const { url, ...rest } = image;
      return rest;
    })
    : list);
  const next = { ...sheet };
  if (Array.isArray(next.styleImages)) next.styleImages = clean(next.styleImages);
  if (Array.isArray(next.items)) next.items = next.items.map((item) => (item && Array.isArray(item.styleImages) ? { ...item, styleImages: clean(item.styleImages) } : item));
  return next;
};

const offloadStyleImages = async (input, upload = (dataUri) => cloudinaryService.uploadImage(dataUri, { folder: STYLE_IMAGE_FOLDER })) => {
  if (!input || typeof input !== 'object') return input;
  const sheet = withSafePictureUrls(input);
  if (String(process.env.STYLE_IMAGES_TO_CLOUDINARY || '').toLowerCase() === 'false') return sheet;
  const wanted = new Set();
  const collect = (list) => (Array.isArray(list) ? list : []).forEach((image) => {
    if (image && typeof image.dataUrl === 'string' && IMAGE_DATA_URI.test(image.dataUrl)) wanted.add(image.dataUrl);
  });
  collect(sheet.styleImages);
  (Array.isArray(sheet.items) ? sheet.items : []).forEach((item) => collect(item?.styleImages));
  if (!wanted.size) return sheet;

  // A few at a time, each picture once however many places it appears.
  const uploaded = new Map();
  const queue = [...wanted];
  const worker = async () => {
    while (queue.length) {
      const dataUri = queue.shift();
      try {
        const result = await upload(dataUri);
        if (result?.secure_url) uploaded.set(dataUri, { url: result.secure_url, publicId: result.public_id });
      } catch (error) {
        console.error('A style picture could not be uploaded and was kept as it is:', error?.message);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, queue.length) }, worker));

  const convert = (list) => (Array.isArray(list)
    ? list.map((image) => {
      const moved = image && typeof image.dataUrl === 'string' ? uploaded.get(image.dataUrl) : null;
      if (!moved) return image;
      const { dataUrl, ...rest } = image;
      return { ...rest, ...moved };
    })
    : list);
  const next = { ...sheet };
  if (Array.isArray(next.styleImages)) next.styleImages = convert(next.styleImages);
  if (Array.isArray(next.items)) next.items = next.items.map((item) => (item && Array.isArray(item.styleImages) ? { ...item, styleImages: convert(item.styleImages) } : item));
  return next;
};


module.exports = { isCloudinaryUrl, offloadStyleImages, STYLE_IMAGE_FOLDER, IMAGE_DATA_URI };
