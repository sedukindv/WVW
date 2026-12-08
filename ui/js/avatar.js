import { t } from "./i18n.js";

export function resizeAvatar(file, size) {
  return new Promise((resolve, reject) => {
    if (!/^image\/(png|jpeg|webp)$/.test(file.type)) {
      reject(new Error(t("Поддерживаются PNG, JPEG и WebP", "PNG, JPEG and WebP are supported")));
      return;
    }
    if (file.size > 8 * 1024 * 1024) {
      reject(new Error(t("Файл больше 8 МБ", "File is larger than 8 MB")));
      return;
    }
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = size;
      canvas.height = size;
      const context = canvas.getContext("2d");
      const scale = Math.max(size / image.width, size / image.height);
      context.drawImage(image, (size - image.width * scale) / 2, (size - image.height * scale) / 2, image.width * scale, image.height * scale);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL("image/png"));
    };
    image.onerror = () => { URL.revokeObjectURL(url); reject(new Error(t("Не удалось прочитать изображение", "Cannot read the image"))); };
    image.src = url;
  });
}
