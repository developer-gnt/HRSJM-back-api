import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { AccountEntity } from '../../accounting/entities/account.entity';
import { AccountingEntryEntity } from '../../accounting/entities/accounting-entry.entity';
import { AccountingEntryLineEntity } from '../../accounting/entities/accounting-entry-line.entity';
import { AccountType, ReferenceType } from '../../accounting/enums/accounting.enums';
import { ReceiptEntryEntity } from '../../receipt-entries/entities/receipt-entry.entity';
import { ReceiptPaymentMethod, ReceiptStatus } from '../../receipt-entries/enums/receipt-entry.enums';
import {
  RenewalPaymentStatus,
  RenewalRequestEntity,
  RenewalStatus,
} from '../entities/renewal-request.entity';
import { MembershipEntity } from '../../memberships/entities/membership.entity';
import { MembershipStatus } from '../../../common/enums/membership-status.enum';
import { AuditService } from '../../audit/services/audit.service';
import {
  CreateRenewalDto,
  ListRenewalsDto,
  ReviewRenewalDto,
  UpdateRenewalPaymentDto,
} from '../dto/renewal.dto';

import { NotificationsService } from '../../notifications/services/notifications.service';
import { ReceiptEntity } from '../../membership-payments/entities/receipt.entity';
import {
  RenewalCalculationService,
  RenewalQuoteResult,
} from './renewal-calculation.service';

@Injectable()
export class RenewalsService {
  constructor(
    @InjectRepository(RenewalRequestEntity)
    private readonly renewalsRepo: Repository<RenewalRequestEntity>,
    @InjectRepository(MembershipEntity)
    private readonly membershipsRepo: Repository<MembershipEntity>,
    @InjectRepository(ReceiptEntity)
    private readonly receiptsRepo: Repository<ReceiptEntity>,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly calculationService: RenewalCalculationService,
    private readonly dataSource: DataSource,
  ) {}

  async apply(dto: CreateRenewalDto, requestedBy: string): Promise<RenewalRequestEntity> {
    const membership = await this.membershipsRepo.findOne({
      where: { id: dto.membership_id },
      relations: ['category', 'user'],
    });

    if (!membership) {
      throw new NotFoundException({
        message: 'Membership not found',
        code: 'MEMBERSHIP_NOT_FOUND',
        details: { membership_id: dto.membership_id },
      });
    }

    // Must be active or expired to renew
    const eligibleStatuses: string[] = [
      MembershipStatus.ACTIVE,
      MembershipStatus.EXPIRED,
      MembershipStatus.APPROVED,
    ];
    if (!eligibleStatuses.includes(membership.status)) {
      throw new BadRequestException({
        message: `Membership in status ${membership.status} is not eligible for renewal`,
        code: 'MEMBERSHIP_NOT_ELIGIBLE_FOR_RENEWAL',
        details: { status: membership.status },
      });
    }

    // 30-day renewal window validation: allow renewal only within 30 days before expiry date or after expiry
    if (membership.expiry_date) {
      const now = new Date();
      const currentExpiry = new Date(membership.expiry_date);
      const isOverdue = currentExpiry.getTime() < now.getTime();
      const daysRemaining = !isOverdue
        ? Math.ceil((currentExpiry.getTime() - now.getTime()) / (1000 * 60 * 60 * 24))
        : 0;

      if (!isOverdue && daysRemaining > 30) {
        throw new BadRequestException({
          message: 'Membership renewal is allowed only within 30 days before the expiry date.',
          code: 'RENEWAL_WINDOW_NOT_OPEN',
          details: { daysRemaining, expiryDate: membership.expiry_date },
        });
      }
    }

    const pastRenewals = await this.renewalsRepo.find({
      where: { membership_id: membership.id },
      order: { created_at: 'ASC' },
    });

    const quote = this.calculationService.calculateQuote({
      membership,
      successfulRenewals: pastRenewals,
      overridePeriodsCount: dto.period_years,
    });

    if (quote.requires_verification) {
      throw new BadRequestException({
        message: `Membership renewal requires administrative verification: ${quote.verification_reason}`,
        code: 'MEMBERSHIP_VERIFICATION_REQUIRED',
        details: { reason: quote.verification_reason },
      });
    }

    const periodYears = quote.periods.length > 0 ? quote.periods.length : (dto.period_years ?? 1);
    const amount = quote.total_payable;

    const renewal = this.renewalsRepo.create({
      membership_id: dto.membership_id,
      requested_by: requestedBy,
      user_id: requestedBy || dto.user_id,
      period_years: periodYears,
      amount,
      payment_method: dto.payment_method || 'CASH',
      transaction_id: dto.transaction_id || null,
      payment_status: RenewalPaymentStatus.PENDING,
      status: RenewalStatus.PENDING,
      member_note: dto.member_note || null,
      previous_expiry: membership.expiry_date,
      created_by: requestedBy,
      updated_by: requestedBy,
    });

    const saved = await this.renewalsRepo.save(renewal);

    await this.audit.record({
      event: 'renewal.applied',
      actorId: requestedBy,
      entityType: 'membership_renewals',
      entityId: saved.id,
      metadata: {
        membershipId: membership.id,
        amount,
        periodYears,
      },
    });

    // Real-time notifications to member and admins
    await this.notifications.sendToUser(
      requestedBy,
      'Renewal Request Submitted',
      `Your renewal request for membership #${membership.membership_number || ''} has been submitted for ${periodYears} year(s).`,
      requestedBy,
    );
    await this.notifications.sendToAdmins(
      'New Renewal Request',
      `Member #${membership.membership_number || ''} submitted a renewal request for ₹${amount}.`,
      requestedBy,
    );

    return saved;
  }

  async list(dto: ListRenewalsDto): Promise<{
    items: RenewalRequestEntity[];
    meta: { page: number; limit: number; total: number; totalPages: number };
  }> {
    const page = dto.page ?? 1;
    const limit = dto.limit ?? 20;

    const qb = this.renewalsRepo
      .createQueryBuilder('renewal')
      .leftJoinAndSelect('renewal.membership', 'membership')
      .leftJoinAndSelect('membership.user', 'user')
      .leftJoinAndSelect('renewal.requested_by_user', 'requested_by_user')
      .orderBy('renewal.created_at', 'DESC')
      .skip((page - 1) * limit)
      .take(limit);

    if (dto.status) {
      qb.andWhere('renewal.status = :status', { status: dto.status });
    }
    if (dto.payment_status) {
      qb.andWhere('renewal.payment_status = :paymentStatus', {
        paymentStatus: dto.payment_status,
      });
    }
    if (dto.membership_id) {
      qb.andWhere('renewal.membership_id = :membershipId', {
        membershipId: dto.membership_id,
      });
    }

    const [items, total] = await qb.getManyAndCount();

    return {
      items,
      meta: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  async listMyRenewals(userId: string): Promise<RenewalRequestEntity[]> {
    return this.renewalsRepo.find({
      where: { requested_by: userId },
      relations: ['membership'],
      order: { created_at: 'DESC' },
    });
  }

  async listForMembership(membershipNumber: string): Promise<RenewalRequestEntity[]> {
    const membership = await this.membershipsRepo.findOne({
      where: { membership_number: membershipNumber },
    });

    if (!membership) {
      throw new NotFoundException({
        message: `Membership ${membershipNumber} not found`,
        code: 'MEMBERSHIP_NOT_FOUND',
      });
    }

    return this.renewalsRepo.find({
      where: { membership_id: membership.id },
      relations: ['membership'],
      order: { created_at: 'DESC' },
    });
  }

  async getById(
    id: string,
    actingUserId: string,
    isAdmin = false,
  ): Promise<RenewalRequestEntity> {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
    if (!isUuid) {
      throw new NotFoundException({
        message: 'Renewal request not found',
        code: 'RENEWAL_NOT_FOUND',
        details: { id },
      });
    }

    const renewal = await this.renewalsRepo.findOne({
      where: { id },
      relations: ['membership', 'membership.user', 'requested_by_user'],
    });

    if (!renewal) {
      throw new NotFoundException({
        message: 'Renewal request not found',
        code: 'RENEWAL_NOT_FOUND',
        details: { id },
      });
    }

    if (!isAdmin && renewal.requested_by !== actingUserId && renewal.membership?.user_id !== actingUserId) {
      throw new ForbiddenException({
        message: 'You are not authorized to view this renewal request',
        code: 'ACCESS_DENIED',
      });
    }

    return renewal;
  }

  async approve(
    id: string,
    dto: ReviewRenewalDto,
    actingUserId: string,
  ): Promise<RenewalRequestEntity> {
    const renewal = await this.renewalsRepo.findOne({ where: { id } });
    if (!renewal) {
      throw new NotFoundException({
        message: 'Renewal request not found',
        code: 'RENEWAL_NOT_FOUND',
      });
    }

    if (renewal.status !== RenewalStatus.PENDING) {
      throw new BadRequestException({
        message: `Cannot approve renewal with status ${renewal.status}`,
        code: 'INVALID_STATUS_TRANSITION',
      });
    }

    renewal.status = RenewalStatus.APPROVED;
    renewal.admin_remark = dto.admin_remark ?? renewal.admin_remark;
    renewal.reviewed_by = actingUserId;
    renewal.reviewed_at = new Date();
    renewal.updated_by = actingUserId;

    const saved = await this.renewalsRepo.save(renewal);

    await this.notifications.sendToUser(
      renewal.requested_by,
      'Renewal Request Approved',
      `Your membership renewal request has been approved. Remarks: ${renewal.admin_remark || 'Approved by Admin'}.`,
      actingUserId,
    );

    return saved;
  }

  async reject(
    id: string,
    dto: ReviewRenewalDto,
    actingUserId: string,
  ): Promise<RenewalRequestEntity> {
    const renewal = await this.renewalsRepo.findOne({ where: { id } });
    if (!renewal) {
      throw new NotFoundException({
        message: 'Renewal request not found',
        code: 'RENEWAL_NOT_FOUND',
      });
    }

    if (renewal.status !== RenewalStatus.PENDING) {
      throw new BadRequestException({
        message: `Cannot reject renewal with status ${renewal.status}`,
        code: 'INVALID_STATUS_TRANSITION',
      });
    }

    renewal.status = RenewalStatus.REJECTED;
    renewal.admin_remark = dto.admin_remark ?? renewal.admin_remark;
    renewal.reviewed_by = actingUserId;
    renewal.reviewed_at = new Date();
    renewal.updated_by = actingUserId;

    const saved = await this.renewalsRepo.save(renewal);

    await this.notifications.sendToUser(
      renewal.requested_by,
      'Renewal Request Rejected',
      `Your renewal request was not approved. Remarks: ${renewal.admin_remark || 'Rejected by Admin'}.`,
      actingUserId,
    );

    return saved;
  }

  async updatePayment(
    id: string,
    dto: UpdateRenewalPaymentDto,
    actingUserId: string,
  ): Promise<RenewalRequestEntity> {
    const renewal = await this.renewalsRepo.findOne({ where: { id } });
    if (!renewal) {
      throw new NotFoundException({
        message: 'Renewal request not found',
        code: 'RENEWAL_NOT_FOUND',
      });
    }

    renewal.payment_status = dto.payment_status;
    if (dto.transaction_id) {
      renewal.transaction_id = dto.transaction_id;
    }
    renewal.updated_by = actingUserId;

    return this.renewalsRepo.save(renewal);
  }

  async activate(id: string, actingUserId: string): Promise<RenewalRequestEntity> {
    const renewal = await this.renewalsRepo.findOne({
      where: { id },
      relations: ['membership'],
    });

    if (!renewal) {
      throw new NotFoundException({
        message: 'Renewal request not found',
        code: 'RENEWAL_NOT_FOUND',
      });
    }

    if (renewal.payment_status !== RenewalPaymentStatus.SUCCESS && renewal.status !== RenewalStatus.APPROVED) {
      throw new BadRequestException({
        message: 'Renewal must be approved or payment confirmed before activation',
        code: 'RENEWAL_NOT_READY_FOR_ACTIVATION',
      });
    }

    const membership = await this.membershipsRepo.findOne({
      where: { id: renewal.membership_id },
      relations: ['user'],
    });

    if (!membership) {
      throw new NotFoundException({
        message: 'Membership not found',
        code: 'MEMBERSHIP_NOT_FOUND',
      });
    }

    const now = new Date();
    const currentExpiry = membership.expiry_date ? new Date(membership.expiry_date) : now;
    const baseDate = currentExpiry > now ? currentExpiry : now;

    const newExpiry = new Date(baseDate.getTime() + renewal.period_years * 365 * 24 * 60 * 60 * 1000);
    membership.expiry_date = newExpiry;
    membership.status = MembershipStatus.ACTIVE;
    membership.updated_by = actingUserId;
    await this.membershipsRepo.save(membership);

    const year = now.getFullYear();
    const rand = Math.floor(10000 + Math.random() * 90000);
    const receiptNumber = `HRSJM-REC-${year}-${rand}`;
    renewal.status = RenewalStatus.ACTIVE;
    renewal.payment_status = RenewalPaymentStatus.SUCCESS;
    renewal.previous_expiry = currentExpiry;
    renewal.new_expiry = newExpiry;
    renewal.receipt_number = receiptNumber;
    renewal.reviewed_by = actingUserId;
    renewal.reviewed_at = now;
    renewal.updated_by = actingUserId;

    const saved = await this.renewalsRepo.save(renewal);

    // Auto-generate official Receipt record for member receipts list
    const receipt = this.receiptsRepo.create({
      receipt_number: receiptNumber,
      receipt_date: now,
      user_id: renewal.requested_by,
      amount: renewal.amount,
      payment_method: renewal.payment_method || 'ONLINE',
      receipt_type: 'RENEWAL',
      issued_to: (membership as any)?.user?.full_name ?? 'Member',
      notes: `Membership Renewal (${renewal.period_years} Year Extension)`,
      created_by: actingUserId,
      updated_by: actingUserId,
    });
    await this.receiptsRepo.save(receipt);

    // Atomically post double-entry journal and generate receipt voucher in receipt_entries
    try {
      const isCash = renewal.payment_method === 'CASH';
      const receivingCode = isCash ? '1002' : '1001';
      const entryDate = now;

      await this.dataSource.transaction(async (manager) => {
        let renAcc = await manager.findOne(AccountEntity, { where: { account_code: '4002' } });
        if (!renAcc) renAcc = await manager.findOne(AccountEntity, { where: { account_type: AccountType.INCOME } });
        let recAcc = await manager.findOne(AccountEntity, { where: { account_code: receivingCode } });
        if (!recAcc) recAcc = await manager.findOne(AccountEntity, { where: { account_type: AccountType.ASSET } });

        if (renAcc && recAcc) {
          const journal = await manager.save(AccountingEntryEntity, {
            entry_number: `JV-${entryDate.getFullYear()}-${Math.floor(10000 + Math.random() * 90000)}`,
            entry_date: entryDate,
            reference_type: ReferenceType.RENEWAL_PAYMENT,
            reference_id: saved.id,
            narration: `Membership renewal payment verified (${renewal.period_years} yr extension)`,
            total_debit: renewal.amount,
            total_credit: renewal.amount,
            is_balanced: true,
            created_by: actingUserId,
          });

          await manager.save(AccountingEntryLineEntity, [
            {
              accounting_entry_id: journal.id,
              account_id: recAcc.id,
              debit: renewal.amount,
              credit: 0,
              narration: `Renewal payment received (${renewal.payment_method})`,
            },
            {
              accounting_entry_id: journal.id,
              account_id: renAcc.id,
              debit: 0,
              credit: renewal.amount,
              narration: 'Membership renewal income',
            },
          ]);

          let seq = 1;
          try {
            const seqRes = await manager.query(`SELECT nextval('receipt_voucher_number_seq') AS seq`);
            seq = parseInt(seqRes?.[0]?.seq ?? '1', 10);
          } catch {
            seq = Math.floor(1000 + Math.random() * 9000);
          }
          const y = entryDate.getUTCFullYear();
          const m = String(entryDate.getUTCMonth() + 1).padStart(2, '0');
          const d = String(entryDate.getUTCDate()).padStart(2, '0');
          const voucherNumber = `REC-${y}${m}${d}-${String(seq).padStart(5, '0')}`;

          let recMethod: ReceiptPaymentMethod = ReceiptPaymentMethod.BANK_TRANSFER;
          const rawMethod = String(renewal.payment_method || '').toUpperCase();
          if (rawMethod === 'CASH') recMethod = ReceiptPaymentMethod.CASH;
          else if (rawMethod === 'CHEQUE') recMethod = ReceiptPaymentMethod.CHEQUE;
          else if (rawMethod === 'CARD') recMethod = ReceiptPaymentMethod.CARD;
          else if (rawMethod === 'UPI' || rawMethod.includes('ONLINE') || rawMethod.includes('CASHFREE')) recMethod = ReceiptPaymentMethod.UPI;

          const memberUser = (membership as any)?.user;
          const appData = (membership?.application_data as Record<string, any>) || {};
          const memberName = memberUser?.full_name || appData.full_name || 'Member';
          const donorPhone = memberUser?.mobile_number || appData.mobile_number || '';
          const donorEmail = memberUser?.email || appData.email || '';
          const contactParts = [donorPhone, donorEmail].filter(Boolean).join(' / ');
          const memberNumber = membership?.membership_number || 'Pending';
          const categoryName = (membership as any)?.category?.name || appData.package_name || 'Annual Membership';
          const refNum = renewal.transaction_id || renewal.receipt_number || `REF-${voucherNumber}`;

          const receiptEntry = manager.create(ReceiptEntryEntity, {
            voucher_number: voucherNumber,
            receipt_date: entryDate,
            received_from: `${memberName} (Member: ${memberNumber})`.slice(0, 150).trim(),
            income_account_id: renAcc.id,
            received_in_account_id: recAcc.id,
            amount: renewal.amount,
            payment_method: recMethod,
            reference_number: refNum.slice(0, 100),
            description: `Membership Renewal | Member: ${memberName}${contactParts ? ` (${contactParts})` : ''} | Status: Renewed Member (ID: ${memberNumber}) | Extension: ${renewal.period_years || 1} Year(s) | Category: ${categoryName} | Payment ID: ${refNum}`,
            status: ReceiptStatus.POSTED,
            accounting_entry_id: journal.id,
            created_by: actingUserId,
          });
          await manager.save(receiptEntry);
        }
      });
    } catch (renVoucherErr: any) {
      console.warn(`[RenewalsService] Could not auto-generate renewal receipt voucher: ${renVoucherErr?.message}`);
    }

    await this.notifications.sendToUser(
      renewal.requested_by,
      'Membership Renewal Activated! 🎉',
      `Your membership #${membership.membership_number} has been renewed and is now valid until ${newExpiry.toISOString().slice(0, 10)}. Receipt #${renewal.receipt_number}.`,
      actingUserId,
    );
    await this.notifications.sendToAdmins(
      'Membership Renewal Payment Received 💳',
      `Member #${membership.membership_number} renewed membership for ${renewal.period_years} year(s). Receipt #${renewal.receipt_number}.`,
      actingUserId,
    );

    return saved;
  }

  async getRenewalsByMembershipId(membershipId: string): Promise<RenewalRequestEntity[]> {
    return this.renewalsRepo.find({
      where: { membership_id: membershipId },
      order: { created_at: 'DESC' },
    });
  }

  async getRenewalQuoteForUser(userId: string): Promise<RenewalQuoteResult> {
    const membership = await this.membershipsRepo.findOne({
      where: { user_id: userId },
      relations: ['category', 'user'],
      order: { created_at: 'DESC' },
    });

    if (!membership) {
      throw new NotFoundException({
        message: 'No membership found for current user',
        code: 'MEMBERSHIP_NOT_FOUND',
      });
    }

    const renewals = await this.renewalsRepo.find({
      where: { membership_id: membership.id },
      order: { created_at: 'ASC' },
    });

    return this.calculationService.calculateQuote({
      membership,
      successfulRenewals: renewals,
    });
  }

  async getRenewalQuote(
    membershipId: string,
    actingUserId?: string,
    isAdmin = false,
  ): Promise<RenewalQuoteResult> {
    let membership = await this.membershipsRepo.findOne({
      where: { id: membershipId },
      relations: ['category', 'user'],
    });

    if (!membership) {
      membership = await this.membershipsRepo.findOne({
        where: { membership_number: membershipId },
        relations: ['category', 'user'],
      });
    }

    if (!membership) {
      throw new NotFoundException({
        message: 'Membership not found',
        code: 'MEMBERSHIP_NOT_FOUND',
        details: { membership_id: membershipId },
      });
    }

    if (!isAdmin && actingUserId && membership.user_id !== actingUserId) {
      throw new ForbiddenException({
        message: 'You are not authorized to view quote for this membership',
        code: 'ACCESS_DENIED',
      });
    }

    const renewals = await this.renewalsRepo.find({
      where: { membership_id: membership.id },
      order: { created_at: 'ASC' },
    });

    return this.calculationService.calculateQuote({
      membership,
      successfulRenewals: renewals,
    });
  }
}

