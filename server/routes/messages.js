const { addMessage, getMessages } = require("../controllers/messageController");
const verifyJWT = require("../middleware/verifyJWT");
const router = require("express").Router();

router.use(verifyJWT);

router.post("/addmsg/", addMessage);
router.post("/getmsg/", getMessages);

module.exports = router;
