'use strict';

const path = require('path');
const Sequelize = require('sequelize');
const env = process.env.NODE_ENV || 'development';
const config = require(__dirname + '/../config/config.js')[env];
const db = {};

const activeModelFiles = [
  'staffUser.js',
  'customer.js',
  'invoice.js',
  'orderSheet.js',
  'store.js',
  'department.js',
  'fabric.js',
  'omsNotification.js',
  'pushSubscription.js',
  'inventoryAllocation.js',
  'stockMovement.js',
  'inventoryEditRequest.js',
  'jobComment.js',
  'tailorWeeklyRecord.js',
  'staffLoginEvent.js',
  'sentInvoice.js',
  // Backs OMS settings and membership tiers as JSON rows, which avoids a
  // table per feature in an environment where migrations do not run.
  'platformSettings.js',
  'admin.js',
  'user.js',
  'personalProfile.js',
  'businessProfile.js',
  'connection.js',
  'opportunity.js',
  'opportunityInterest.js',
  'notification.js',
  'booking.js',
  'auditLog.js',
  'shopifyStore.js',
  'shopifyOrder.js',
  'shopifySyncEvent.js',
];

let sequelize;
if (config.use_env_variable) {
  sequelize = new Sequelize(process.env[config.use_env_variable], config);
} else {
  sequelize = new Sequelize(config.database, config.username, config.password, config);
}

activeModelFiles.forEach((file) => {
  const model = require(path.join(__dirname, file))(sequelize, Sequelize.DataTypes);
  db[model.name] = model;
});

Object.keys(db).forEach(modelName => {
  if (db[modelName].associate) {
    db[modelName].associate(db);
  }
});

db.sequelize = sequelize;
db.Sequelize = Sequelize;

module.exports = db;
