/* Клиент API: CSRF, ошибки, загрузки. */

let csrf = "";
let onUnauthorized = () => {};

export class ApiError extends Error {
  constructor(message, status, data) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

export function setCsrf(value) {
  csrf = value || "";
}

export function getCsrf() {
  return csrf;
}

export function setUnauthorizedHandler(handler) {
  onUnauthorized = handler;
}

export async function request(path, { method = "GET", body, headers = {}, raw = false, signal, keepalive = false } = {}) {
  const options = { method, signal, keepalive, credentials: "same-origin", headers: { Accept: "application/json", ...headers } };
  if (body !== undefined && !raw) {
    options.body = JSON.stringify(body);
    options.headers["Content-Type"] = "application/json";
  } else if (body !== undefined) {
    options.body = body;
  }
  if (method !== "GET" && csrf) options.headers["X-CSRF-Token"] = csrf;

  let response;
  try {
    response = await fetch(path, options);
  } catch (error) {
    if (error.name === "AbortError") throw error;
    throw new ApiError("Сервер недоступен. Проверьте соединение.", 0, null);
  }
  const type = response.headers.get("content-type") || "";
  let data = null;
  if (type.includes("application/json")) {
    data = await response.json().catch(() => null);
  } else if (!raw) {
    data = await response.text();
  }
  if (response.status === 401) {
    const isLogin = path.endsWith("/api/aurora/auth/login");
    if (!isLogin) onUnauthorized();
    const message = (data && data.error) || (isLogin ? "Неверное имя пользователя или пароль" : "Сеанс завершён");
    throw new ApiError(message, 401, data);
  }
  if (!response.ok) {
    const message = (data && data.error) || `Ошибка ${response.status}`;
    throw new ApiError(message, response.status, data);
  }
  return data;
}

export const api = {
  get: (path) => request(path),
  post: (path, body = {}) => request(path, { method: "POST", body }),
  put: (path, body = {}) => request(path, { method: "PUT", body }),
  del: (path, body = {}) => request(path, { method: "DELETE", body }),
  upload: (path, blob, headers = {}) => request(path, { method: "POST", body: blob, raw: true, headers: { "Content-Type": "application/zip", ...headers } }),
};
