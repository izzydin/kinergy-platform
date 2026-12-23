# Manual Operativo del Presentador — Kynergy Intelligence (Demo Unificada RAG + Agendamiento)

**Hito:** DEMO-04 (alineado con `DEMO-04.0`, `R6.1` y `R5.6.2-R4`)  
**Destinatarios:** Presentadores Técnicos, Ingenieros de Soluciones, Equipo de Producto  
**Objetivo:** Guía operativa paso a paso para preparar, ejecutar y recuperar la demostración unificada y **no mutante** de Kynergy Intelligence en el entorno local aislado.  
**Duración Total Estimada:** 12–16 minutos

> [!IMPORTANT]
> **Separación Local vs. Producción:** El código por defecto (`ai.config.ts`) y `.env` mantienen `AI_LANGGRAPH_ENABLED=false`. Las variables de activación en este manual se aplican **únicamente al proceso local de demostración** y **no** modifican la configuración por defecto ni autorizan activación en producción (`AI-14` permanece separado). El arranque y apagado de servicios se ejecuta en una tarea previa a la demo, no como parte de este documento.

---

## 1. Prerrequisitos de Hardware, Dependencias y Configuración Local

### 1.1 Dependencias Locales Requeridas

- **Hardware Local:** GPU NVIDIA con >= 8 GB VRAM (probado en `RTX 3060 Ti`), >= 16 GB RAM de sistema.
- **PostgreSQL Demo:** Base de datos `kinergy_dev`, puerto `5433` (contenedor `kinergy-demo-postgres`), con extensión `pgvector` y almacenamiento de checkpoints LangGraph (`ai_langgraph_checkpoints`).
- **Ollama:** `http://127.0.0.1:11434` con los modelos `qwen3:4b` y `bge-m3:latest` disponibles y precalentados antes de iniciar la reunión.
- **API NestJS:** `http://127.0.0.1:3000` (`GET /api/v1/health`).
- **Frontend Vite:** `http://localhost:4200/`.

### 1.2 Variables de Entorno Solo para el Proceso Local Demo API

Este procedimiento de arranque pertenece únicamente al ensayo previo a la demo autorizado por separado (_pre-demo dry run_) y no se ejecuta durante la presentación en vivo con el cliente.

1. Confirmar que **PostgreSQL** (`kinergy-demo-postgres`, puerto `5433`) y **Ollama** (`http://127.0.0.1:11434`) ya se encuentran disponibles.
2. En una terminal dedicada para la **API**, aplicar las variables de entorno únicamente al proceso actual (sin modificar `.env` ni `ai.config.ts`, donde `AI_LANGGRAPH_ENABLED=false` sigue siendo el valor por defecto) y arrancar la API:

```powershell
$env:AI_ENABLED = "true"
$env:AI_LLM_PROVIDER = "ollama"
$env:AI_EMBEDDING_PROVIDER = "ollama"
$env:AI_OLLAMA_BASE_URL = "http://127.0.0.1:11434"
$env:AI_CHAT_MODEL = "qwen3:4b"
$env:AI_EMBEDDING_MODEL = "bge-m3:latest"
$env:AI_LANGGRAPH_ENABLED = "true"
$env:LANGGRAPH_CHECKPOINTER_PROVIDER = "postgres"

node dist/apps/api/src/main.js
```

3. En una **terminal separada**, iniciar el **frontend**:

```powershell
pnpm nx serve web
```

_(No se modifican archivos de configuración ni variables de entorno persistentes. Esta configuración local no autoriza activación en producción.)_

### 1.3 Verificación Previa y Calentamiento (30 Minutos Antes)

1. Confirmar `GET http://127.0.0.1:3000/api/v1/health` -> `status: "ok"`, `database.status: "connected"`.
2. Confirmar que `qwen3:4b` y `bge-m3:latest` responden en `http://127.0.0.1:11434/api/tags` y ejecutar una consulta de calentamiento para evitar latencia de arranque en frío.
3. Abrir `http://localhost:4200/` e iniciar sesión con la cuenta sintética local (`owner@kinergy.platform`).
4. Iniciar una conversación limpia en **AI Assistant** (`/intelligence/chat`).

---

## 2. Secuencia de Demostración Verificada (No Mutante)

### Sección A — Gestión de Conocimiento (`2–3 min`)

- **Pantalla:** _Knowledge Center_ (`/intelligence/knowledge`).
- **Qué esperar en pantalla:** El _Knowledge Center_ muestra actualmente **17 documentos lógicos visibles** (`ACTIVE`, `ALL_STAFF` en el tenant `tenant-kinergy-main`):
  - **6 documentos sintéticos** preparados como corpus principal de la demostración:
    1. `Visión General de Servicios Kynergy`
    2. `Políticas de Membresía del Gimnasio`
    3. `Servicios de Kinesiología y Readaptación Funcional`
    4. `Política de Cancelación y Reprogramación de Citas`
    5. `Guía de Servicios de Nutrición Deportiva`
    6. `Prueba de Seguridad y Defensa ante Inyecciones de Prompt`
  - **11 documentos adicionales del corpus de evaluación** (`eval-01` a `eval-11`), que también permanecen visibles y accesibles en la misma biblioteca.
- **Regla de presentación:** Esperar ver los **17** documentos en pantalla y **no** afirmar que el _Knowledge Center_ contiene únicamente 6 documentos.
- **Aclaración técnica:** Los **17** documentos lógicos visibles tampoco equivalen al total de `2,247` filas subyacentes en la tabla `knowledge_documents`, las cuales corresponden a registros distribuidos entre múltiples tenants en la base local y no a 2,247 documentos visibles en la interfaz.
- **Estado de verificación:** En el ensayo (`DEMO-04.2`) se verificó la carga de la página y la visibilidad del listado de 17 documentos (sin abrir ni validar individualmente los 17 documentos). La interfaz de carga e ingestión del _Knowledge Center_ está implementada y probada a nivel de componentes, pero **no fue verificada en ejecución**.
- **Regla estricta:** **No** subir, aprobar, eliminar ni reprocesar documentos durante la demostración con el cliente, ni dar a entender que se puede ingerir un documento nuevo en vivo durante la sesión.

### Sección B — Preguntas de Negocio Fundamentadas (`3–4 min`)

- **Prompt verificado principal:**
  ```text
  ¿Cuál es la diferencia entre los servicios del gimnasio y los de kinesiología en el centro?
  ```
- **Comportamiento esperado:**
  - Respuesta en español fundamentada en la base documental.
  - Cita interactiva verificable (`Fuente 1: Visión General de Servicios Kynergy`) que puede abrirse para inspeccionar su origen.
  - Sin tarjetas de agendamiento cuando actúa como interrupción informativa durante un flujo activo.
- **Escenarios candidatos de ensayo (no verificados en la última regresión integrada de navegador):**
  - _Candidato de ensayo — primera sesión:_ `¿Qué debo llevar y a qué hora debo llegar para mi primera sesión de kinesiología?` _(escenario candidato de ensayo; no verificado en `R5.6.2-R4` ni en `T4.4.6`)._
  - _Candidato de ensayo — abstención clínica / intención no soportada:_ Pregunta de prescripción médica o dosis de fármacos _(escenario candidato de ensayo; el manejo de intenciones no soportadas y la abstención clínica **no** fueron verificados en la última regresión integrada de navegador y requieren verificación separada)._

### Sección C — Asistente de Agendamiento (`3 min`)

- **Acción:** Iniciar una **conversación nueva**.
- **Prompt verificado:**
  ```text
  Quiero agendar una cita para Joan Peterson el 2026-12-29
  ```
- **Comportamiento esperado:**
  - Reconoce la intención `CREATE_APPOINTMENT`.
  - Retiene al beneficiario `Joan Peterson` y la fecha solicitada `2026-12-29`.
  - Solicita únicamente el profesional asignado y la hora de la cita (`Aclaración de cita`).
  - No crea ninguna cita ni operación de reserva.
- **Evidencia de referencia:** Extracción aislada en vivo (`T4.4.6`): `10,035 ms`, `1` intento, `metadata.status=INCOMPLETE` (derivado determinísticamente). En `R5.6.2-R4`, el turno completo finalizó en `16,085.72 ms`.

### Sección D — Interrupción con RAG (`2–3 min`)

- **Acción:** En la **misma conversación**, enviar:
  ```text
  ¿Cuál es la diferencia entre los servicios del gimnasio y los de kinesiología en el centro?
  ```
- **Comportamiento esperado:**
  - Enrutamiento informativo hacia RAG aun con el flujo de agenda activo.
  - Respuesta fundamentada con `1` cita verificada (`Visión General de Servicios Kynergy`) en la regresión.
  - Sin tarjetas de agendamiento.
  - El flujo de agendamiento activo permanece intacto.
- **Evidencia de referencia (`R5.6.2-R4`):** Turno completo en `18,012.57 ms` (`10,805 ms` de generación RAG).

### Sección E — Reanudación del Flujo de Agendamiento (`2–3 min`)

- **Acción:** En la **misma conversación**, enviar:
  ```text
  Para Joan Peterson con Therapist Demo el 2026-12-29
  ```
- **Comportamiento esperado:**
  - Retiene `Joan Peterson` y `2026-12-29`.
  - Acepta `Therapist Demo`.
  - Reduce la aclaración pendiente únicamente a la hora de la cita (`appointment time`).
  - Continúa el flujo existente en lugar de iniciar uno nuevo.
- **Evidencia de referencia (`R5.6.2-R4`):** Turno completo en `6,908.18 ms`, sin extracción duplicada, sin `EXTRACTION_TIMEOUT` ni `OUTCOME_UNKNOWN`.
- **Regla estricta de cierre:** **Detenerse aquí.** No hacer clic en botones de confirmación, reserva ni agendamiento.

---

## 3. Tiempos y Guía para el Presentador

| Sección                            | Duración aproximada |
| ---------------------------------- | ------------------: |
| Gestión de Conocimiento            |             2–3 min |
| Preguntas de Negocio Fundamentadas |             3–4 min |
| Asistente de Agendamiento          |               3 min |
| Interrupción con RAG               |             2–3 min |
| Reanudación del Flujo              |             2–3 min |

- El pipeline de agendamiento utiliza un **presupuesto de ejecución compartido de `30,000 ms` (`30 s`)**.
- La latencia local observada de extremo a extremo con `qwen3:4b` en la regresión integrada fue de aproximadamente **7 a 18 segundos por turno** (`6.9 s` a `18.0 s`).
- El presupuesto de `30,000 ms` es un **límite de ejecución del backend**, **no** un SLA garantizado de tiempo de respuesta en el frontend. El comportamiento visible para el usuario puede depender del polling del frontend, las condiciones de red, la disponibilidad del proveedor y el manejo de fallos.
- Precalentar `qwen3:4b` y `bge-m3:latest` antes de que se conecte el cliente; **no** prometer que cada respuesta terminará o aparecerá en la UI exactamente a los `30` segundos ni ofrecer tiempos fijos de respuesta.

---

## 4. Fallos y Plan de Contingencia (Fallback)

> [!CAUTION]
> **Nunca** omitir autorización, editar registros manualmente en PostgreSQL, desactivar validaciones de seguridad ni habilitar mutaciones de reserva como solución alternativa.

| Situación                               | Acción Recomendada                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Ollama no disponible**                | Verificar si `ollama serve` está activo en `127.0.0.1:11434`. Si no puede recuperarse en vivo, explicar el fallo seguro (_fail-closed_) y mostrar los reportes verificados (`T4.4.6`, `R5.6.2-R4`).                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **Modelo no cargado**                   | Confirmar `qwen3:4b` y `bge-m3:latest` en `/api/tags` antes de la sesión; si falta carga en VRAM, esperar unos segundos al primer warm-up antes de reintentar.                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **Fallo en health check de API**        | Verificar `GET http://127.0.0.1:3000/api/v1/health` y la conectividad de `kinergy-demo-postgres` (`5433`). No iniciar la demo si la salud falla.                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **Frontend no carga**                   | Verificar `http://localhost:4200/` y recargar la pestaña tras confirmar que Vite está escuchando.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **Respuesta excede el tiempo esperado** | No hacer doble clic ni reenviar el turno repetidamente. Recordar que `30,000 ms` es un límite de ejecución compartido en backend y no un SLA exacto de UI; esperar la resolución del polling del frontend o un estado terminal visible según la disponibilidad del proveedor y el manejo de fallos.                                                                                                                                                                                                                                                                                                                        |
| **Flujo de agendamiento no se reanuda** | **1.** Detener la demostración de continuidad y **no** afirmar que la continuidad del flujo funcionó. **2.** Conservar el identificador de conversación de la ejecución fallida y la evidencia diagnóstica disponible. **3.** **No** reenviar repetidamente el mismo turno ni iniciar otra conversación/flujo como solución alternativa (_nunca_ presentar una conversación nueva como prueba de reanudación de un flujo existente). **4.** Si corresponde, mostrar la evidencia previamente registrada en `R5.6.2-R4`, aclarándola explícitamente como una regresión exitosa anterior y no como la sesión en vivo actual. |
| **Cita faltante o no se puede abrir**   | Confirmar que se envió el prompt exacto de Sección B/D (`Visión General de Servicios Kynergy`); si persiste, no improvisar contenido y continuar con la verificación documental del _Knowledge Center_.                                                                                                                                                                                                                                                                                                                                                                                                                    |
