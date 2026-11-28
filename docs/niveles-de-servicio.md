# Niveles de servicio de GymHub

## Indicadores (SLI): qué se mide
| SLI | Definición | Fuente |
|---|---|---|
| Disponibilidad | % de pruebas de disponibilidad exitosas (GET / cada 5 min desde 3 ubicaciones) | Application Insights · availabilityResults |
| Latencia | Percentil 95 del tiempo de respuesta del servidor | Application Insights · requests (o AppServiceHTTPLogs) |
| Tasa de errores | % de peticiones con respuesta 5xx | Application Insights · requests |
| Éxito de despliegues | % de despliegues sin fallas ni reversión | Azure DevOps · Environments |

## Objetivos (SLO): ventana móvil de 30 días
| SLI | Pruebas (F1) | Preproducción (F1) | Producción (propuesta) |
|---|---|---|---|
| Disponibilidad | ≥ 95 % (mejor esfuerzo, la app se duerme) | ≥ 99.0 % | ≥ 99.9 % |
| Latencia p95 | ≤ 1500 ms | ≤ 1500 ms | ≤ 800 ms |
| Tasa de errores 5xx | ≤ 2 % | ≤ 1 % | ≤ 0.5 % |
| Éxito de despliegues | ≥ 80 % | ≥ 90 % | ≥ 95 % |

## Acuerdo (SLA) propuesto al gimnasio (producción)
- Disponibilidad mensual del CRM y de la API de la app: **99.5 %** en horario de operación (06:00–22:00, hora del centro de México).
- Incidentes críticos (no se puede registrar asistencia o pagos): respuesta en **≤ 1 h** y solución o alternativa en **≤ 4 h**.
- Compensación: 10 % de la mensualidad del servicio si la disponibilidad baja de 99.5 %; 25 % si baja de 99.0 %.
- Exclusiones: mantenimientos avisados con 48 h, fallas del proveedor de internet del gimnasio, fuerza mayor.
- El SLA es **más holgado** que el SLO interno (99.5 % frente a 99.9 %) para tener margen antes de incumplir con el cliente.
- Requisito técnico: producción en un plan con SLA de Microsoft (App Service B1/S1 o superior). El plan F1 actual **no tiene SLA**; por eso pruebas y preproducción solo tienen SLO.

## Presupuesto de errores
Presupuesto = 100 % − SLO.
| Ambiente | SLO disponibilidad | Presupuesto (30 días) |
|---|---|---|
| Preproducción | 99.0 % | 1 % ≈ 7 h 12 min de caída |
| Producción | 99.9 % | 0.1 % ≈ 43 min de caída |

Política de uso:
- **Consumo < 50 %:** se libera normalmente.
- **50 % – 100 %:** solo se liberan correcciones y mejoras de confiabilidad; preproducción requiere 2 aprobaciones.
- **> 100 % (agotado):** se congela la liberación de funcionalidades nuevas hasta recuperar el SLO; análisis post-incidente obligatorio.
- El presupuesto restante se calcula con la consulta KQL "Presupuesto de errores restante" del monitoreo.

## Relación métricas ↔ niveles de servicio
| Métrica (herramienta) | SLI | SLO que vigila | Alerta |
|---|---|---|---|
| Availability (prueba estándar) | Disponibilidad | ≥ 99.0 % preprod | Disponibilidad < 99 % en 15 min |
| Server response time | Latencia | p95 ≤ 1500 ms | Promedio > 1500 ms en 15 min |
| Failed requests | Tasa de errores | ≤ 1 % | > 5 fallas en 5 min |
| Umbrales de k6 en el pipeline | Latencia y errores bajo carga | p95 ≤ 1500 ms, errores < 1 % | Falla la etapa Rendimiento |
| Historial de Environments | Éxito de despliegues | ≥ 90 % | Prueba de humo en rojo |

## Métricas de desempeño, confiabilidad y disponibilidad
- **Desempeño:** tiempo de respuesta (p50/p95), solicitudes por minuto, CPU y memoria del App Service, duración de dependencias (SQL, Mongo).
- **Confiabilidad:** tasa de errores, excepciones, MTTR, tasa de fallas de cambios y frecuencia de despliegue (métricas DORA, desde Azure DevOps).
- **Disponibilidad:** % de pruebas de disponibilidad exitosas y tiempo de inactividad acumulado.

## Evaluación (la llena QA con datos reales)
| SLI | SLO | Resultado medido | ¿Cumple? |
|---|---|---|---|
| Disponibilidad preprod | ≥ 99.0 % | ___ % | ___ |
| Latencia p95 (k6) | ≤ 1500 ms | ___ ms | ___ |
| Tasa de errores | ≤ 1 % | ___ % | ___ |
| Éxito de despliegues | ≥ 90 % | ___ % | ___ |

## Plan de mejora
| Hallazgo | Impacto en SLI | Acción | Responsable |
|---|---|---|---|
| Arranque en frío del plan F1 (sin Always On) | Latencia y disponibilidad | Producción en B1 con *Always On* | Noe |
| Azure SQL serverless se pausa | Primera petición lenta | En producción, mínimo de vCores sin auto-pausa | Emiliano |
| Atlas abierto a 0.0.0.0/0 | Riesgo de seguridad | IP de salida fija (NAT Gateway) o *private endpoint* en un plan de pago | Emiliano |
| La prueba de humo solo valida `GET /` | Fallas de BD no detectadas | Endpoint `/salud` que verifique SQL y Mongo; usarlo en humo y disponibilidad | Noe |
| e2e y Android con `continueOnError` | Regresiones podrían pasar | Estabilizarlos y volverlos obligatorios | Flor |
| Cobertura < 80 % (DoD) | Calidad | Pruebas e2e de controladores | Flor |
| Despliegue sin reversión rápida | Éxito de despliegues / MTTR | *Deployment slots* (S1) con intercambio y reversión | Noe |
| Notificaciones por sondeo (sin Redis) | Desempeño | Azure Cache for Redis en producción | Giovanni |
