import { Test } from '@nestjs/testing';
import {
  CancelRecurrenceSeriesHandler,
  CreateRecurrenceSeriesHandler,
  EditFutureOccurrencesHandler,
  EditSingleOccurrenceHandler,
  GenerateRecurringOccurrencesHandler,
  NOOP_SCHEDULING_UNIT_OF_WORK,
  RECURRENCE_IDEMPOTENCY_PORT,
  SCHEDULING_UNIT_OF_WORK,
  SkipRecurrenceOccurrenceHandler,
} from '@kinergy-platform/core';
import {
  PrismaRecurrenceIdempotencyAdapter,
  PrismaSchedulingUnitOfWork,
} from '@kinergy-platform/core/server';
import { SchedulingModule } from '../scheduling.module';
import { PrismaService } from '../../platform/persistence/prisma/prisma.service';
import { AuthenticationGuard } from '../../platform/identity/guards/authentication.guard';
import { AuthorizationGuard } from '../../platform/identity/authorization/authorization.guard';

describe('SchedulingModule Unit-of-Work DI Safety (NestJS TestingModule)', () => {
  it('binds SCHEDULING_UNIT_OF_WORK to PrismaSchedulingUnitOfWork and injects it into all six recurrence handlers', async () => {
    const mockPrismaService = {
      $transaction: jest.fn(),
      getClient: jest.fn(),
    };

    const moduleRef = await Test.createTestingModule({
      imports: [SchedulingModule],
    })
      .overrideProvider(PrismaService)
      .useValue(mockPrismaService)
      .overrideGuard(AuthenticationGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(AuthorizationGuard)
      .useValue({ canActivate: () => true })
      .compile();

    const uow = moduleRef.get(SCHEDULING_UNIT_OF_WORK);
    expect(uow).toBeInstanceOf(PrismaSchedulingUnitOfWork);
    expect(uow).not.toBe(NOOP_SCHEDULING_UNIT_OF_WORK);

    const idemAdapter = moduleRef.get(RECURRENCE_IDEMPOTENCY_PORT);
    expect(idemAdapter).toBeInstanceOf(PrismaRecurrenceIdempotencyAdapter);

    const handlers = [
      moduleRef.get(GenerateRecurringOccurrencesHandler),
      moduleRef.get(CreateRecurrenceSeriesHandler),
      moduleRef.get(SkipRecurrenceOccurrenceHandler),
      moduleRef.get(EditSingleOccurrenceHandler),
      moduleRef.get(EditFutureOccurrencesHandler),
      moduleRef.get(CancelRecurrenceSeriesHandler),
    ];

    for (const handler of handlers) {
      expect(handler).toBeDefined();
      const injectedUow = (handler as unknown as { unitOfWork: unknown }).unitOfWork;
      expect(injectedUow).toBeInstanceOf(PrismaSchedulingUnitOfWork);
      expect(injectedUow).toBe(uow);
      expect(injectedUow).not.toBe(NOOP_SCHEDULING_UNIT_OF_WORK);
    }
  });
});
