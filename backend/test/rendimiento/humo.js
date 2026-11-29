// Prueba de carga ligera sobre el ambiente de pruebas (k6).
// Umbrales alineados con los SLO de GymHub (docs/niveles-de-servicio.md).
import http from 'k6/http';
import { check, sleep } from 'k6';

const BASE = __ENV.BASE_URL;

export const options = {
  stages: [
    { duration: '30s', target: 5 },  // calentamiento (F1 arranca en frío)
    { duration: '1m', target: 10 },  // carga sostenida: 10 usuarios virtuales
    { duration: '15s', target: 0 },
  ],
  thresholds: {
    http_req_failed: ['rate<0.01'],     // SLO: menos de 1 % de errores
    http_req_duration: ['p(95)<1500'],  // SLO: p95 menor a 1.5 s
  },
};

export default function () {
  const raiz = http.get(`${BASE}/`);
  check(raiz, { 'GET / responde 200': (r) => r.status === 200 });

  const login = http.post(`${BASE}/auth/login`, JSON.stringify({ correo: 'no-existe@gymhub.dev', password: 'x' }), {
    headers: { 'Content-Type': 'application/json' },
    tags: { name: 'POST /auth/login (credenciales inválidas)' },
    responseCallback: http.expectedStatuses(400, 401),
  });
  check(login, { 'login inválido se rechaza': (r) => r.status === 400 || r.status === 401 });

  sleep(1);
}
