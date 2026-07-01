const express = require('express');
const { getStealthServers } = require('../controllers/serverController');

const router = express.Router();

// Camouflaged endpoint — looks like a standard health monitoring path.
// Returns the server list wrapped in an innocuous health-check response.
router.route('/').get(getStealthServers);

module.exports = router;
