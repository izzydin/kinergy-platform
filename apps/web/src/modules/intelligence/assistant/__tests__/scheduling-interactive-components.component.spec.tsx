import '@testing-library/jest-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import { AppointmentDetailCard, AvailabilitySlotSelector, formatFacilityTime } from '../components';
import {
  SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
  type AvailabilitySlotsInteraction,
  type ProposalConfirmationInteraction,
} from '../types/scheduling-interaction.types';

function makeAvailabilityInteraction(
  overrides?: Partial<AvailabilitySlotsInteraction>,
): AvailabilitySlotsInteraction {
  return {
    kind: 'AVAILABILITY_SLOTS',
    schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
    therapistLabel: 'Lic. María Pérez',
    dateIso: '2026-12-20',
    facilityTimeZone: 'America/La_Paz',
    notice: 'Los horarios se muestran en la zona horaria de la sede.',
    slots: [
      {
        slotId: 'slot-1',
        label: '10:00 - 11:00',
        startTimeIso: '2026-12-20T14:00:00.000Z',
        endTimeIso: '2026-12-20T15:00:00.000Z',
        roomId: 'room-1',
      },
      {
        slotId: 'slot-2',
        label: '11:00 - 12:00',
        startTimeIso: '2026-12-20T15:00:00.000Z',
        endTimeIso: '2026-12-20T16:00:00.000Z',
        roomId: 'room-2',
      },
    ],
    ...overrides,
  };
}

function makeProposalInteraction(
  overrides?: Partial<ProposalConfirmationInteraction>,
): ProposalConfirmationInteraction {
  return {
    kind: 'PROPOSAL_CONFIRMATION',
    schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
    operationId: 'op-123',
    proposalHash: 'hash-abc',
    operationType: 'BOOK',
    expiresAtIso: '2026-12-20T14:30:00.000Z',
    status: 'AWAITING_CONFIRMATION',
    summary: 'Agendar cita para Carlos López con Lic. María Pérez el 2026-12-20 de 10:00 a 11:00.',
    ...overrides,
  };
}

describe('AI-13.10.4 — Interactive Availability and Appointment Components', () => {
  describe('formatFacilityTime', () => {
    it('formats UTC timestamps in the facility timezone', () => {
      expect(formatFacilityTime('2026-12-19T14:00:00.000Z', 'America/La_Paz', '10:00')).toBe(
        '10:00',
      );
    });

    it('falls back when timestamp or timezone is invalid', () => {
      expect(formatFacilityTime('not-a-date', 'America/La_Paz', 'fallback')).toBe('fallback');
      expect(formatFacilityTime('2026-12-19T14:00:00.000Z', 'Invalid/Zone_XYZ', 'fallback')).toBe(
        'fallback',
      );
    });
  });

  describe('AvailabilitySlotSelector', () => {
    it('renders single and multiple slots and emits SELECT_SLOT with backend slot metadata', () => {
      const onSelectSlot = jest.fn();
      render(
        <AvailabilitySlotSelector
          interaction={makeAvailabilityInteraction()}
          onSelectSlot={onSelectSlot}
        />,
      );

      expect(screen.getByTestId('scheduling-availability-card')).toBeInTheDocument();
      const buttons = screen.getAllByRole('button');
      expect(buttons).toHaveLength(2);
      expect(buttons[0]).toHaveAttribute('aria-pressed', 'false');

      fireEvent.click(buttons[0]!);
      expect(buttons[0]).toHaveAttribute('aria-pressed', 'true');
      expect(onSelectSlot).toHaveBeenCalledTimes(1);
      expect(onSelectSlot).toHaveBeenCalledWith({
        userPrompt: 'Selecciono el horario 10:00 - 11:00',
        action: {
          actionType: 'SELECT_SLOT',
          slotId: 'slot-1',
          startTimeIso: '2026-12-20T14:00:00.000Z',
          endTimeIso: '2026-12-20T15:00:00.000Z',
          roomId: 'room-1',
        },
      });
    });

    it('renders single slot cleanly and marks clicked slot with aria-pressed=true', () => {
      const onSelectSlot = jest.fn();
      render(
        <AvailabilitySlotSelector
          interaction={makeAvailabilityInteraction({
            slots: [
              {
                slotId: 'slot-only',
                label: '09:00 - 10:00',
                startTimeIso: '2026-12-20T13:00:00.000Z',
                endTimeIso: '2026-12-20T14:00:00.000Z',
                roomId: 'room-1',
              },
            ],
          })}
          onSelectSlot={onSelectSlot}
        />,
      );

      const btn = screen.getByRole('button');
      expect(btn).toHaveAttribute('aria-pressed', 'false');
      fireEvent.click(btn);
      expect(btn).toHaveAttribute('aria-pressed', 'true');
    });

    it('renders empty state when no slots are available', () => {
      render(
        <AvailabilitySlotSelector
          interaction={makeAvailabilityInteraction({ slots: [] })}
          onSelectSlot={jest.fn()}
        />,
      );

      expect(screen.getByTestId('availability-empty-state')).toHaveTextContent(
        'No hay horarios disponibles para esta fecha.',
      );
      expect(screen.queryAllByRole('button')).toHaveLength(0);
    });

    it('disables slot buttons while isSubmittingAction is true', () => {
      render(
        <AvailabilitySlotSelector
          interaction={makeAvailabilityInteraction()}
          isSubmittingAction={true}
          onSelectSlot={jest.fn()}
        />,
      );

      for (const btn of screen.getAllByRole('button')) {
        expect(btn).toBeDisabled();
      }
    });
  });

  describe('AppointmentDetailCard', () => {
    it.each([
      ['BOOK', 'Confirmar nueva cita'],
      ['RESCHEDULE', 'Confirmar reprogramación de cita'],
      ['CANCEL', 'Confirmar cancelación de cita'],
    ] as const)('renders title for %s operation', (operationType, expectedTitle) => {
      render(<AppointmentDetailCard interaction={makeProposalInteraction({ operationType })} />);

      expect(screen.getByTestId('scheduling-proposal-card')).toHaveAttribute(
        'aria-label',
        expectedTitle,
      );
      expect(screen.getByText(expectedTitle)).toBeInTheDocument();
    });

    it.each([
      ['AWAITING_CONFIRMATION', 'Pendiente de confirmación (AWAITING_CONFIRMATION)'],
      ['CONFIRMED', 'Confirmada (CONFIRMED)'],
      ['REJECTED', 'Rechazada (REJECTED)'],
      ['EXPIRED', 'Expirada (EXPIRED)'],
    ] as const)('renders status badge for %s', (status, expectedBadge) => {
      render(<AppointmentDetailCard interaction={makeProposalInteraction({ status })} />);

      expect(screen.getByTestId('proposal-status-badge')).toHaveTextContent(expectedBadge);
    });

    it('renders long summary with break-words and optional children', () => {
      const longSummary =
        'Reprogramación de sesión de kinesiología traumatológica de miembro inferior con seguimiento clínico extendido y evaluación postural completa.';
      render(
        <AppointmentDetailCard interaction={makeProposalInteraction({ summary: longSummary })}>
          <button type="button">Acción de prueba</button>
        </AppointmentDetailCard>,
      );

      expect(screen.getByText(longSummary)).toHaveClass('break-words');
      expect(screen.getByRole('button', { name: 'Acción de prueba' })).toBeInTheDocument();
    });
  });
});
