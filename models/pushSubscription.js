'use strict';

// One browser or phone a member of staff has allowed notifications on. A person
// can have several (a laptop and a phone), and the same one is never stored twice.
module.exports = (sequelize, DataTypes) => sequelize.define('PushSubscription', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  staffId: { type: DataTypes.UUID, allowNull: false },
  role: { type: DataTypes.STRING(40), allowNull: false },
  endpoint: { type: DataTypes.TEXT, allowNull: false, unique: true },
  p256dh: { type: DataTypes.TEXT, allowNull: false },
  auth: { type: DataTypes.TEXT, allowNull: false },
  userAgent: { type: DataTypes.STRING(300), allowNull: true },
}, {
  tableName: 'PushSubscriptions',
  timestamps: true,
  indexes: [{ fields: ['staffId'] }, { fields: ['role'] }],
});
