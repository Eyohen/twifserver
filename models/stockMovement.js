'use strict';

// The stock ledger: one row for every change to an inventory item's stock, whatever
// caused it. Nothing is ever changed or removed, so an item's balance can be traced
// from the day it was added to today, each step with its reason, who did it, and when.
module.exports = (sequelize, DataTypes) => sequelize.define('StockMovement', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  fabricId: { type: DataTypes.UUID, allowNull: false },
  fabricName: { type: DataTypes.STRING(160), allowNull: false },
  unit: { type: DataTypes.STRING(24), allowNull: true },
  // opening (stock when the item was added), adjustment (an approved add or deduct),
  // usage (released to production), return (taken back from an order).
  type: { type: DataTypes.STRING(24), allowNull: false },
  // Signed: positive adds to stock, negative takes from it.
  change: { type: DataTypes.DECIMAL(12, 2), allowNull: false },
  balanceAfter: { type: DataTypes.DECIMAL(12, 2), allowNull: false },
  store: { type: DataTypes.STRING(80), allowNull: true },
  storeBalanceAfter: { type: DataTypes.DECIMAL(12, 2), allowNull: true },
  reason: { type: DataTypes.TEXT, allowNull: false },
  // The order it was used on, or the edit request it came from.
  reference: { type: DataTypes.STRING(80), allowNull: true },
  byName: { type: DataTypes.STRING(120), allowNull: false },
  byRole: { type: DataTypes.STRING(40), allowNull: true },
  byId: { type: DataTypes.UUID, allowNull: true },
  // For an adjustment: the Owner or Admin who approved it.
  approvedBy: { type: DataTypes.STRING(120), allowNull: true },
}, {
  tableName: 'StockMovements',
  timestamps: true,
  indexes: [{ fields: ['fabricId', 'createdAt'] }],
});
