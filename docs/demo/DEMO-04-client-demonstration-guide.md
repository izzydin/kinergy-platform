# Guía de Demostración para Clientes — Kynergy Intelligence (Asistente Unificado)

**Hito:** DEMO-04  
**Audiencia:** Clientes, Gerencia de Operaciones, Equipos Clínicos y de Tecnología  
**Idioma:** Español  
**Estado:** Demostración Local Unificada (Entorno de Desarrollo Aislado)

> [!NOTE]
> **Alcance y Limitaciones:** Esta es una demostración en un entorno de desarrollo local que utiliza **datos y documentos sintéticos**. **No** es un despliegue en producción. El flujo de agendamiento demostrado se detiene antes de confirmar o crear una cita, y esta demostración local **no** establece rendimiento, disponibilidad ni preparación operativa en producción.

---

## 1. Qué hace Kynergy Intelligence

**Kynergy Intelligence** reúne en una sola interfaz conversacional dos capacidades pensadas para equipos clínicos y administrativos:

1. **Respuestas basadas en conocimiento institucional:** Responde preguntas sobre servicios y políticas del centro apoyándose en los documentos autorizados del **Centro de Conocimiento**, mostrando citas verificables para consultar la fuente.
2. **Asistente guiado de agendamiento:** Interpreta solicitudes en lenguaje natural para agendar citas, identifica los datos ya entregados, solicita únicamente la información faltante y conserva el contexto de la solicitud incluso si el usuario interrumpe con otra pregunta.

---

## 2. Recorrido de la Demostración

### Sección A — Gestión de Conocimiento

En el **Centro de Conocimiento** se muestran actualmente **17 documentos de conocimiento visibles** en el entorno de demostración:

- **6 documentos sintéticos** preparados específicamente como corpus principal para esta demostración:
  1. `Visión General de Servicios Kynergy`
  2. `Políticas de Membresía del Gimnasio`
  3. `Servicios de Kinesiología y Readaptación Funcional`
  4. `Política de Cancelación y Reprogramación de Citas`
  5. `Guía de Servicios de Nutrición Deportiva`
  6. `Prueba de Seguridad y Defensa ante Inyecciones de Prompt`
- **11 documentos adicionales** pertenecientes al corpus de evaluación utilizado para pruebas y evaluación de calidad, que se muestran junto con los anteriores en el entorno actual.

Durante la sesión con el cliente no se cargan, aprueban, eliminan ni reprocesan documentos, ni se realiza ingesta de documentos nuevos en vivo; esta sección muestra los documentos ya indexados disponibles en la biblioteca. _(Nota: la pantalla de carga e ingestión está implementada y probada a nivel de componentes, pero no fue verificada en ejecución durante la validación integrada de navegador.)_

### Sección B — Preguntas de Negocio Fundamentadas

Se envía una consulta en español sobre los servicios del centro:

```text
¿Cuál es la diferencia entre los servicios del gimnasio y los de kinesiología en el centro?
```

El asistente responde en español basándose en la documentación disponible y muestra una cita interactiva (`Visión General de Servicios Kynergy`) que permite revisar el documento fuente. _(Cualquier escenario adicional, como preguntas sobre preparación para la primera sesión o abstención clínica / solicitudes fuera de alcance, corresponde únicamente a candidatos de ensayo aún no verificados en la última validación integrada de navegador.)_

### Sección C — Asistente de Agendamiento

En una conversación nueva se envía una solicitud incompleta:

```text
Quiero agendar una cita para Joan Peterson el 2026-12-29
```

El asistente reconoce la intención de agendar una cita, conserva al paciente (`Joan Peterson`) y la fecha (`2026-12-29`), y solicita los datos faltantes (profesional asignado y hora de la cita) sin crear ninguna reserva.

### Sección D — Interrupción con Pregunta Informativa

Sin cerrar ni reiniciar la conversación de agenda, el usuario hace una pregunta no relacionada:

```text
¿Cuál es la diferencia entre los servicios del gimnasio y los de kinesiología en el centro?
```

El asistente responde con información fundamentada y cita verificable, sin mostrar tarjetas de agenda y sin perder ni avanzar erróneamente el flujo de agendamiento que estaba abierto.

### Sección E — Reanudación del Flujo de Agendamiento

A continuación, en la misma conversación, el usuario retoma su solicitud original agregando al profesional:

```text
Para Joan Peterson con Therapist Demo el 2026-12-29
```

El asistente continúa el flujo previo, conserva `Joan Peterson` y `2026-12-29`, incorpora a `Therapist Demo` y solicita únicamente el dato restante (la hora de la cita). **La demostración se detiene en este punto** sin confirmar ni crear ninguna cita.

---

## 3. Resguardos de Seguridad y Alcance

- **Sin inventar datos:** Cuando falta información obligatoria para agendar (por ejemplo, profesional u hora), el asistente la solicita explícitamente en lugar de asumirla.
- **Sin confirmar sin autorización:** El flujo mostrado en esta demostración se detiene en la etapa de aclaración previa y nunca ejecuta reservas reales.
- **Entorno local controlado:** Las respuestas y tiempos observados corresponden exclusivamente a hardware local de desarrollo con datos sintéticos y no representan niveles de servicio en producción.
