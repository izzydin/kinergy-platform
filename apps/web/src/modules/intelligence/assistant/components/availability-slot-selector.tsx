import React, { useEffect, useState } from 'react';
import { Calendar, Check, Clock } from 'lucide-react';
import { Button } from '@kinergy-platform/ui';
import type {
  AvailabilitySlotOption,
  AvailabilitySlotsInteraction,
  SchedulingTurnActionMetadata,
} from '../types/scheduling-interaction.types';

export interface AvailabilitySlotSelectorProps {
  readonly interaction: AvailabilitySlotsInteraction;
  readonly isSubmittingAction?: boolean;
  readonly onSelectSlot?: (params: {
    readonly userPrompt: string;
    readonly action: SchedulingTurnActionMetadata;
  }) => void;
}

export function formatFacilityTime(iso: string, timeZone: string, fallbackLabel: string): string {
  try {
    const dt = new Date(iso);
    if (Number.isNaN(dt.getTime())) {
      return fallbackLabel;
    }
    return new Intl.DateTimeFormat('es-BO', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone,
    }).format(dt);
  } catch {
    return fallbackLabel;
  }
}

/**
 * Interactive slot selector driven strictly by backend-provided availability.
 * Local `selectedSlotId` is strictly transient UI state and never authoritative.
 */
export const AvailabilitySlotSelector: React.FC<AvailabilitySlotSelectorProps> = ({
  interaction,
  isSubmittingAction = false,
  onSelectSlot,
}) => {
  const [selectedSlotId, setSelectedSlotId] = useState<string | null>(null);

  useEffect(() => {
    setSelectedSlotId(null);
  }, [interaction.dateIso, interaction.slots]);

  const handleSelect = (slot: AvailabilitySlotOption) => {
    setSelectedSlotId(slot.slotId);
    onSelectSlot?.({
      userPrompt: `Selecciono el horario ${slot.label}`,
      action: {
        actionType: 'SELECT_SLOT',
        slotId: slot.slotId,
        startTimeIso: slot.startTimeIso,
        endTimeIso: slot.endTimeIso,
        roomId: slot.roomId,
      },
    });
  };

  return (
    <section
      data-testid="scheduling-availability-card"
      aria-label="Horarios disponibles"
      className="mt-3 w-full min-w-0 rounded-xl border border-primary/25 bg-primary/5 p-3 text-xs"
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 font-semibold text-foreground break-words">
          <Calendar className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
          <span className="break-words">
            {interaction.therapistLabel} · {interaction.dateIso}
          </span>
        </div>
        <span className="shrink-0 text-[11px] text-muted-foreground">
          {interaction.facilityTimeZone}
        </span>
      </div>

      {interaction.slots.length === 0 ? (
        <p data-testid="availability-empty-state" className="text-muted-foreground">
          No hay horarios disponibles para esta fecha.
        </p>
      ) : (
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Opciones de horario">
          {interaction.slots.map((slot) => {
            const isSelected = selectedSlotId === slot.slotId;
            const formattedStart = formatFacilityTime(
              slot.startTimeIso,
              interaction.facilityTimeZone,
              slot.label,
            );
            const displayLabel = slot.label || formattedStart;
            return (
              <Button
                key={slot.slotId}
                type="button"
                size="sm"
                variant={isSelected ? 'default' : 'outline'}
                aria-pressed={isSelected}
                disabled={isSubmittingAction || !onSelectSlot}
                onClick={() => handleSelect(slot)}
                className={`h-7 max-w-full text-xs ${
                  isSelected ? '' : 'border-primary/30 bg-background hover:bg-primary/10'
                }`}
              >
                {isSelected ? (
                  <Check className="mr-1 h-3 w-3 shrink-0" aria-hidden="true" />
                ) : (
                  <Clock className="mr-1 h-3 w-3 shrink-0 text-primary" aria-hidden="true" />
                )}
                <span className="truncate">{displayLabel}</span>
              </Button>
            );
          })}
        </div>
      )}

      <p className="mt-2 text-[11px] text-muted-foreground break-words">{interaction.notice}</p>
    </section>
  );
};
