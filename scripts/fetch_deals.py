#!/usr/bin/env python3
"""
CardWool Radar — Bank Card Promotions & Wool Aggregator
=======================================================
Runs automatically every 2 days via GitHub Actions (or manually via workflow_dispatch)
to scrape real-time bank card deals from open public Chinese deal & news feeds,
normalize wool slang, classify by bank / card type / category, deduplicate,
merge with curated recurring bank calendar perks, and write data/deals.json.

Optional zero-cost mobile push notifications (configure in GitHub Repo Secrets):
  - BARK_URL        (iOS Bark prefix, e.g. https://api.day.app/<key>)
  - PUSHPLUS_TOKEN  (WeChat PushPlus token)
  - SERVERCHAN_KEY  (WeChat ServerChan SendKey)
  - MY_BANKS        (Optional repo variable, comma-separated bank IDs e.g. cmb,ccb,icbc)
"""

from __future__ import annotations

import hashlib
import html as html_lib
import json
import logging
import os
import random
import re
import time
import urllib.parse
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import requests

# ---------------------------------------------------------------------------
# Constants & Configuration
# ---------------------------------------------------------------------------

BJ_TZ = timezone(timedelta(hours=8))
ROOT_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT_DIR / "data"
DEALS_PATH = DATA_DIR / "deals.json"

HTTP_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
    ),
    "Accept-Language": "zh-CN,zh;q=0.9",
}

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)
logger = logging.getLogger("cardwool")

# 18 Major Chinese Banks & Payment Channels
BANKS: List[Dict[str, Any]] = [
    # 国有六大行
    {
        "id": "icbc", "name": "工商银行", "short_name": "工行", "group": "国有六大行",
        "color": "#C8161D", "app_name": "工银e生活 / 中国工商银行",
        "supports_debit": True, "supports_credit": True,
        "keywords": ["工商银行", "工行", "工银", "爱购", "融e购", "i豆"],
    },
    {
        "id": "ccb", "name": "建设银行", "short_name": "建行", "group": "国有六大行",
        "color": "#0066B3", "app_name": "建行生活 / 中国建设银行",
        "supports_debit": True, "supports_credit": True,
        "keywords": ["建设银行", "建行", "龙卡", "龙支付", "惠省钱", "建行生活", "cc豆"],
    },
    {
        "id": "abc", "name": "农业银行", "short_name": "农行", "group": "国有六大行",
        "color": "#008E74", "app_name": "中国农业银行",
        "supports_debit": True, "supports_credit": True,
        "keywords": ["农业银行", "农行", "掌银", "小豆乐园", "农行小豆", "浓情相伴"],
    },
    {
        "id": "boc", "name": "中国银行", "short_name": "中行", "group": "国有六大行",
        "color": "#B81C22", "app_name": "缤纷生活 / 中国银行",
        "supports_debit": True, "supports_credit": True,
        "keywords": ["中国银行", "中行", "缤纷生活", "福仔"],
    },
    {
        "id": "bocom", "name": "交通银行", "short_name": "交行", "group": "国有六大行",
        "color": "#1D3C85", "app_name": "买单吧 / 交通银行",
        "supports_debit": True, "supports_credit": True,
        "keywords": ["交通银行", "交行", "买单吧", "最红星期五", "最红"],
    },
    {
        "id": "psbc", "name": "邮储银行", "short_name": "邮储", "group": "国有六大行",
        "color": "#007E41", "app_name": "邮储信用卡 / 邮储银行",
        "supports_debit": True, "supports_credit": True,
        "keywords": ["邮储银行", "邮储", "邮政储蓄", "邮政银行"],
    },
    # 主流股份行
    {
        "id": "cmb", "name": "招商银行", "short_name": "招行", "group": "主流股份行",
        "color": "#C7162C", "app_name": "掌上生活 / 招商银行",
        "supports_debit": True, "supports_credit": True,
        "keywords": ["招商银行", "招行", "掌上生活", "小招", "招牌饭票"],
    },
    {
        "id": "cgb", "name": "广发银行", "short_name": "广发", "group": "主流股份行",
        "color": "#A6192E", "app_name": "发现精彩",
        "supports_debit": True, "supports_credit": True,
        "keywords": ["广发银行", "广发", "发现精彩", "超级广发日", "超级发发发"],
    },
    {
        "id": "citic", "name": "中信银行", "short_name": "中信", "group": "主流股份行",
        "color": "#D71920", "app_name": "动卡空间",
        "supports_debit": True, "supports_credit": True,
        "keywords": ["中信银行", "中信", "动卡空间", "9分享兑", "精彩365"],
    },
    {
        "id": "pingan", "name": "平安银行", "short_name": "平安", "group": "主流股份行",
        "color": "#EA5504", "app_name": "平安口袋银行",
        "supports_debit": True, "supports_credit": True,
        "keywords": ["平安银行", "平安口袋", "平安信用卡", "日日惊喜", "平安好车主"],
    },
    {
        "id": "spdb", "name": "浦发银行", "short_name": "浦发", "group": "主流股份行",
        "color": "#0A4DA2", "app_name": "浦大喜奔",
        "supports_debit": True, "supports_credit": True,
        "keywords": ["浦发银行", "浦发", "浦大喜奔", "66生活", "超6红包"],
    },
    {
        "id": "cib", "name": "兴业银行", "short_name": "兴业", "group": "主流股份行",
        "color": "#004A99", "app_name": "兴业生活",
        "supports_debit": True, "supports_credit": True,
        "keywords": ["兴业银行", "兴业", "兴业生活"],
    },
    {
        "id": "ceb", "name": "光大银行", "short_name": "光大", "group": "主流股份行",
        "color": "#6A1B9A", "app_name": "阳光惠生活",
        "supports_debit": True, "supports_credit": True,
        "keywords": ["光大银行", "光大", "阳光惠生活", "约惠星期五"],
    },
    {
        "id": "cmbc", "name": "民生银行", "short_name": "民生", "group": "主流股份行",
        "color": "#0077C8", "app_name": "全民生活",
        "supports_debit": True, "supports_credit": True,
        "keywords": ["民生银行", "民生", "全民生活", "聚惠民生日"],
    },
    {
        "id": "hxb", "name": "华夏银行", "short_name": "华夏", "group": "主流股份行",
        "color": "#C62828", "app_name": "华彩生活",
        "supports_debit": True, "supports_credit": True,
        "keywords": ["华夏银行", "华夏信用卡", "华彩生活"],
    },
    {
        "id": "local", "name": "地方/城商行", "short_name": "城商行", "group": "主流股份行",
        "color": "#475569", "app_name": "各地方银行 App",
        "supports_debit": True, "supports_credit": True,
        "keywords": ["北京银行", "上海银行", "宁波银行", "江苏银行", "南京银行", "杭州银行", "徽商银行", "农商行", "农信", "城商行"],
    },
    # 通用支付通道
    {
        "id": "unionpay", "name": "云闪付 / 银联", "short_name": "云闪付", "group": "通用支付通道",
        "color": "#E61E2B", "app_name": "云闪付 App",
        "supports_debit": True, "supports_credit": True,
        "keywords": ["云闪付", "银联", "62vip", "62VIP", "积点"],
    },
    {
        "id": "ecny", "name": "数字人民币", "short_name": "数币", "group": "通用支付通道",
        "color": "#D97706", "app_name": "数字人民币 App",
        "supports_debit": True, "supports_credit": False,
        "keywords": ["数字人民币", "数币"],
    },
]

BANK_BY_ID = {b["id"]: b for b in BANKS}

# 31 Mainland Provinces/Municipalities with major city aliases for automatic region tagging
REGIONS: List[Dict[str, Any]] = [
    {"id": "beijing", "name": "北京", "hot": True, "keywords": ["北京", "京城", "海淀", "朝阳", "通州"]},
    {"id": "shanghai", "name": "上海", "hot": True, "keywords": ["上海", "沪上", "浦东", "徐汇"]},
    {"id": "guangdong", "name": "广东", "hot": True, "keywords": ["广东", "深圳", "广州", "东莞", "佛山", "珠海", "惠州", "中山", "汕头", "湛江", "江门", "茂名", "肇庆", "梅州", "清远"]},
    {"id": "zhejiang", "name": "浙江", "hot": True, "keywords": ["浙江", "杭州", "宁波", "温州", "嘉兴", "绍兴", "金华", "台州", "湖州", "舟山", "衢州", "丽水"]},
    {"id": "jiangsu", "name": "江苏", "hot": True, "keywords": ["江苏", "南京", "苏州", "无锡", "常州", "南通", "徐州", "扬州", "盐城", "泰州", "镇江", "淮安", "连云港", "宿迁"]},
    {"id": "sichuan", "name": "四川", "hot": True, "keywords": ["四川", "成都", "绵阳", "德阳", "宜宾", "南充", "泸州", "乐山", "资阳", "眉山", "达州"]},
    {"id": "shandong", "name": "山东", "hot": True, "keywords": ["山东", "济南", "青岛", "烟台", "潍坊", "临沂", "淄博", "济宁", "威海", "泰安", "德州", "聊城", "日照"]},
    {"id": "hubei", "name": "湖北", "hot": True, "keywords": ["湖北", "武汉", "宜昌", "襄阳", "荆州", "黄石", "十堰", "孝感", "荆门", "黄冈", "咸宁"]},
    {"id": "tianjin", "name": "天津", "hot": False, "keywords": ["天津", "滨海新区"]},
    {"id": "chongqing", "name": "重庆", "hot": False, "keywords": ["重庆", "渝中", "江北"]},
    {"id": "fujian", "name": "福建", "hot": False, "keywords": ["福建", "八闽", "福州", "厦门", "泉州", "漳州", "莆田", "宁德", "龙岩", "三明", "南平"]},
    {"id": "henan", "name": "河南", "hot": False, "keywords": ["河南", "郑州", "洛阳", "南阳", "许昌", "新乡", "开封", "安阳", "商丘", "平顶山", "信阳"]},
    {"id": "hunan", "name": "湖南", "hot": False, "keywords": ["湖南", "长沙", "株洲", "湘潭", "衡阳", "岳阳", "常德", "郴州", "邵阳", "益阳", "永州"]},
    {"id": "anhui", "name": "安徽", "hot": False, "keywords": ["安徽", "合肥", "芜湖", "蚌埠", "马鞍山", "安庆", "阜阳", "滁州", "宿州", "六安", "宣城"]},
    {"id": "hebei", "name": "河北", "hot": False, "keywords": ["河北", "石家庄", "唐山", "保定", "廊坊", "沧州", "邯郸", "秦皇岛", "邢台", "张家口", "承德"]},
    {"id": "shaanxi", "name": "陕西", "hot": False, "keywords": ["陕西", "西安", "咸阳", "宝鸡", "榆林", "渭南", "延安", "汉中", "安康"]},
    {"id": "liaoning", "name": "辽宁", "hot": False, "keywords": ["辽宁", "沈阳", "大连", "鞍山", "抚顺", "锦州", "营口", "盘锦", "丹东"]},
    {"id": "jiangxi", "name": "江西", "hot": False, "keywords": ["江西", "南昌", "赣州", "九江", "吉安", "上饶", "宜春", "抚州", "景德镇", "萍乡"]},
    {"id": "guangxi", "name": "广西", "hot": False, "keywords": ["广西", "南宁", "柳州", "桂林", "玉林", "北海", "钦州", "百色", "梧州"]},
    {"id": "shanxi", "name": "山西", "hot": False, "keywords": ["山西", "太原", "大同", "运城", "临汾", "长治", "晋中", "晋城"]},
    {"id": "yunnan", "name": "云南", "hot": False, "keywords": ["云南", "昆明", "曲靖", "大理", "玉溪", "红河", "丽江", "西双版纳"]},
    {"id": "heilongjiang", "name": "黑龙江", "hot": False, "keywords": ["黑龙江", "哈尔滨", "大庆", "齐齐哈尔", "牡丹江", "佳木斯"]},
    {"id": "jilin", "name": "吉林", "hot": False, "keywords": ["吉林", "长春", "延边", "四平", "通化", "松原"]},
    {"id": "guizhou", "name": "贵州", "hot": False, "keywords": ["贵州", "贵阳", "遵义", "安顺", "毕节", "六盘水", "黔南", "黔东南"]},
    {"id": "gansu", "name": "甘肃", "hot": False, "keywords": ["甘肃", "兰州", "天水", "酒泉", "庆阳", "张掖"]},
    {"id": "neimenggu", "name": "内蒙古", "hot": False, "keywords": ["内蒙古", "呼和浩特", "包头", "鄂尔多斯", "赤峰", "通辽", "呼伦贝尔"]},
    {"id": "xinjiang", "name": "新疆", "hot": False, "keywords": ["新疆", "乌鲁木齐", "克拉玛依", "喀什", "伊犁", "昌吉"]},
    {"id": "hainan", "name": "海南", "hot": False, "keywords": ["海南", "海口", "三亚", "儋州", "琼海"]},
    {"id": "ningxia", "name": "宁夏", "hot": False, "keywords": ["宁夏", "银川", "吴忠", "石嘴山", "中卫"]},
    {"id": "qinghai", "name": "青海", "hot": False, "keywords": ["青海", "西宁", "海东"]},
    {"id": "xizang", "name": "西藏", "hot": False, "keywords": ["西藏", "拉萨", "林芝", "日喀则"]},
]

# Avoid false-positive region hits on bank names containing city words (e.g. 北京银行 / 上海银行 / 宁波银行)
BANK_CITY_FALSE_POSITIVES = [
    "北京银行", "上海银行", "宁波银行", "江苏银行", "南京银行", "杭州银行",
    "徽商银行", "广州银行", "成都银行", "重庆银行", "青岛银行", "长沙银行",
    "郑州银行", "西安银行", "兰州银行", "贵州银行", "苏州银行", "天津银行",
    "哈尔滨银行", "盛京银行", "齐鲁银行", "中原银行", "汉口银行", "湖北银行",
]

# Chinese Wool Community Anti-Filter Slang -> Clean Readable Text
SLANG_REPLACEMENTS: List[Tuple[str, str]] = [
    (r"V\.x|v\.x|VX|vx|威信|微芯", "微信"),
    (r"zfb|ZFB|支fu宝|支富宝", "支付宝"),
    (r"亓", "元"),
    (r"奍|巻", "券"),
    (r"荭苞|红苞|荭包", "红包"),
    (r"xing/用卡|狺佣咔|信佣卡|薪用卡", "信用卡"),
    (r"储蓄咔|借记咔", "储蓄卡"),
    (r"亰東䋮融|京dong金融", "京东金融"),
    (r"亰東", "京东"),
    (r"还歀|还宽", "还款"),
    (r"佰條", "白条"),
    (r"升䋮", "升级"),
    (r"好忦", "好价"),
    (r"冲\.鸭", ""),
    (r"5大猫", "5元/大毛活动"),
    (r"银行咔", "银行卡"),
    (r"αρρ|ΑΡΡ", "App"),
    (r"䋮|琻", "金"),
    (r"荬", "买"),
    (r"大洋", "元"),
]

# Exclusion keywords to eliminate non-bank e-commerce spam & irrelevant corporate news
NOISE_KEYWORDS = [
    "回收", "套路", "诈骗", "被骗", "警示", "采购项目", "供应商", "调研公告", "中标",
    "招标", "招聘", "财报", "业绩", "净利润", "获评", "颁奖", "答卷", "峰会", "论坛",
    "处罚", "罚款", "行长", "董秘", "股价", "涨停", "跌停", "个人养老金", "有奖发票",
    "暖足贴", "洗衣液", "卫生纸", "抽纸", "润肤", "猫粮", "狗粮", "洗发水", "牙膏",
    "纸尿裤", "方便面", "捞面", "自营包邮", "旗舰店", "券后", "退款", "证券", "基金",
    "理财产品", "存款利率", "房贷", "LPR", "降息", "红小豆", "柴火大院", "超市券",
]

# Positive deal signal keywords required to keep an item
PROMO_SIGNALS = [
    "立减", "满减", "消费券", "刷卡金", "红包", "半价", "5折", "1元", "一元", "1分",
    "抽奖", "i豆", "cc豆", "小豆", "积点", "积分", "代金券", "还款", "加油", "返现",
    "大毛", "领", "优惠", "福利", "补贴", "特惠", "免单", "喜茶", "麦当劳", "瑞幸",
    "星巴克", "外卖", "奶茶", "饭票", "电影", "66生活", "惠省钱", "最红", "9分享兑",
    "打车", "地铁", "公交", "话费", "电费", "水费", "通用", "有水",
]

# Curated Recurring Bank Calendar Perks (Always verified, matched strictly to user's wallet!)
RECURRING_DEALS: List[Dict[str, Any]] = [
    {
        "id": "rec_cmb_wed50",
        "title": "招行「周三5折」招牌饭票与茶饮半价",
        "summary": "每周三 10:00 起在「掌上生活」App 精选页抢大牌餐饮 5 折代金券及茶饮立减券，名额充足实用度高。",
        "banks": ["cmb"],
        "card_type": "credit",
        "category": "dining",
        "value_hint": "5折 / 省¥20~50",
        "estimated_yuan": 25.0,
        "schedule_type": "weekly",
        "weekdays": [3],
        "schedule_label": "每周三 10:00",
        "path": "掌上生活 App → 精选 → 饭票 → 周三5折",
    },
    {
        "id": "rec_cmb_daily",
        "title": "招行每日签到领积分 + 还款金/消费券",
        "summary": "招商银行 App 搜「热门活动」及掌上生活每日签到抽现金红包、积分与还款立减金，储蓄卡信用卡均参与。",
        "banks": ["cmb"],
        "card_type": "both",
        "category": "lijian",
        "value_hint": "月累计 ¥5~20",
        "estimated_yuan": 5.0,
        "schedule_type": "daily",
        "weekdays": [],
        "schedule_label": "每日签到 / 月度重置",
        "path": "招商银行 App → 热门活动 / 掌上生活 → 签到",
    },
    {
        "id": "rec_ccb_huishengqian",
        "title": "建行「惠省钱」低价购 36 元微信立减金礼包",
        "summary": "每月可低至 0.99~9.9 元抽取 36 元微信立减金+善融券组合包，建行借记卡/信用卡公认每月必薅刚需大毛。",
        "banks": ["ccb"],
        "card_type": "both",
        "category": "lijian",
        "value_hint": "净赚 ¥15~30",
        "estimated_yuan": 20.0,
        "schedule_type": "monthly",
        "weekdays": [],
        "schedule_label": "每月 1 次（月初重置）",
        "path": "中国建设银行 App → 搜索「惠省钱」",
    },
    {
        "id": "rec_ccb_life",
        "title": "建行生活 App 每日签到 + 满减外卖/商超券",
        "summary": "建行生活 App 签到攒积分兑外卖/商超满减券（常见满20减6、满30减10），不限建行持卡人亦可叠加建行卡支付减。",
        "banks": ["ccb"],
        "card_type": "both",
        "category": "dining",
        "value_hint": "约 ¥6~15",
        "estimated_yuan": 8.0,
        "schedule_type": "daily",
        "weekdays": [],
        "schedule_label": "每日可领 / 周末加码",
        "path": "建行生活 App → 首页领券中心 / 签到",
    },
    {
        "id": "rec_icbc_lijian",
        "title": "工行月度微信立减金 + 任务中心抽 i 豆",
        "summary": "中国工商银行 App「任务中心」完成浏览/签到攒 i 豆，可直接 1000 i豆=1元兑换微信立减金或京东E卡。",
        "banks": ["icbc"],
        "card_type": "both",
        "category": "lijian",
        "value_hint": "月省 ¥10~30",
        "estimated_yuan": 12.0,
        "schedule_type": "monthly",
        "weekdays": [],
        "schedule_label": "每月重置 / 每日任务",
        "path": "中国工商银行 App → 搜索「任务中心」/「工银微金融」公众号",
    },
    {
        "id": "rec_icbc_aigou",
        "title": "工行「爱购周末 / 爱购消费季」满减立减",
        "summary": "周末使用工行信用卡微信/支付宝/云闪付消费享随机立减或满减，工银e生活不定期发放商超餐饮满减券。",
        "banks": ["icbc"],
        "card_type": "credit",
        "category": "dining",
        "value_hint": "满减 ¥5~20",
        "estimated_yuan": 10.0,
        "schedule_type": "weekly",
        "weekdays": [6, 7],
        "schedule_label": "每周六、周日",
        "path": "工银e生活 App → 爱购精选",
    },
    {
        "id": "rec_abc_monthly",
        "title": "农行掌银「月度会员礼」领微信/支付宝立减金",
        "summary": "农业银行储蓄卡/信用卡按星级每月可在掌银「热门活动」与「小豆乐园」领 2~20 元微信立减金与支付券。",
        "banks": ["abc"],
        "card_type": "both",
        "category": "lijian",
        "value_hint": "约 ¥5~20",
        "estimated_yuan": 10.0,
        "schedule_type": "monthly",
        "weekdays": [],
        "schedule_label": "每月 1 日起重置",
        "path": "中国农业银行 App → 热门活动 / 小豆乐园",
    },
    {
        "id": "rec_abc_sat",
        "title": "农行信用卡「周六美食半价」+ 天天返现",
        "summary": "每周六上午在农行掌银信用卡频道领餐饮 5 折券（满100减50等），搭配天天返现达标领刷卡金。",
        "banks": ["abc"],
        "card_type": "credit",
        "category": "dining",
        "value_hint": "省 ¥15~50",
        "estimated_yuan": 20.0,
        "schedule_type": "weekly",
        "weekdays": [6],
        "schedule_label": "每周六 10:00",
        "path": "中国农业银行 App → 信用卡 → 浓情相伴/美食半价",
    },
    {
        "id": "rec_boc_monthly",
        "title": "中行「月月领微信立减金」+ 福仔云游记",
        "summary": "中国银行 App 搜索「福仔云游记」和「微信立减金月月领」，1 元或免费领 5~20 元微信立减金/话费券。",
        "banks": ["boc"],
        "card_type": "both",
        "category": "lijian",
        "value_hint": "约 ¥5~20",
        "estimated_yuan": 10.0,
        "schedule_type": "monthly",
        "weekdays": [],
        "schedule_label": "每月重置",
        "path": "中国银行 App → 生活 → 热门活动 / 福仔云游记",
    },
    {
        "id": "rec_boc_platinum",
        "title": "中行信用卡达标领 30 元餐饮/商超代金券",
        "summary": "中行白金及以上信用卡上月消费达标（如 3 笔满 199 元），本月可在缤纷生活领取 30 元麦当劳/瑞幸/商超券。",
        "banks": ["boc"],
        "card_type": "credit",
        "category": "dining",
        "value_hint": "价值 ¥30",
        "estimated_yuan": 30.0,
        "schedule_type": "monthly",
        "weekdays": [],
        "schedule_label": "每月达标领取",
        "path": "缤纷生活 App → 惠付 → 消费达标领好礼",
    },
    {
        "id": "rec_bocom_fri",
        "title": "交行「最红星期五」加油/超市/便利店 5折秒减",
        "summary": "每周五在买单吧 App 抢最红星期五秒减券，覆盖中石化/中石油加油、大型商超、便利店与餐饮，单月最高省百元。",
        "banks": ["bocom"],
        "card_type": "credit",
        "category": "travel",
        "value_hint": "秒减 ¥10~50",
        "estimated_yuan": 20.0,
        "schedule_type": "weekly",
        "weekdays": [5],
        "schedule_label": "每周五 10:00 / 11:00",
        "path": "买单吧 App → 首页 → 最红星期五",
    },
    {
        "id": "rec_cgb_fri",
        "title": "广发「超级广发日」周五 5 折饭票/奶茶券",
        "summary": "每周五在「发现精彩」App 抢大牌餐饮 5 折、星巴克/喜茶/瑞幸特惠券，广发信用卡经典招牌活动。",
        "banks": ["cgb"],
        "card_type": "credit",
        "category": "dining",
        "value_hint": "5折 / 省¥15~50",
        "estimated_yuan": 20.0,
        "schedule_type": "weekly",
        "weekdays": [5],
        "schedule_label": "每周五 10:00",
        "path": "发现精彩 App → 饭票 → 超级广发日",
    },
    {
        "id": "rec_citic_9fen",
        "title": "中信「9分享兑」9 积分兑咖啡/外卖/视频会员",
        "summary": "中信信用卡达标获取权益后，用 9 积分即可在动卡空间兑换瑞幸、星巴克、美团外卖券或立减金。",
        "banks": ["citic"],
        "card_type": "credit",
        "category": "points",
        "value_hint": "价值 ¥15~30",
        "estimated_yuan": 20.0,
        "schedule_type": "monthly",
        "weekdays": [],
        "schedule_label": "每月达标兑换",
        "path": "动卡空间 App → 精选 → 9分享兑",
    },
    {
        "id": "rec_citic_365",
        "title": "中信「精彩 365」周三/周六美食 5 折",
        "summary": "每周三、周六在动卡空间抢全国热门餐饮 5 折代金券（满100减50、满50减25等）。",
        "banks": ["citic"],
        "card_type": "credit",
        "category": "dining",
        "value_hint": "省 ¥25~50",
        "estimated_yuan": 25.0,
        "schedule_type": "weekly",
        "weekdays": [3, 6],
        "schedule_label": "每周三、周六 10:00",
        "path": "动卡空间 App → 精彩365",
    },
    {
        "id": "rec_pingan_daily",
        "title": "平安口袋银行「日日惊喜」+ 88 折加油/立减金",
        "summary": "平安信用卡每月消费达标可抽消费券、微信立减金；好车主卡/车主卡可享每月指定加油 88 折返现。",
        "banks": ["pingan"],
        "card_type": "credit",
        "category": "travel",
        "value_hint": "月省 ¥15~50",
        "estimated_yuan": 20.0,
        "schedule_type": "monthly",
        "weekdays": [],
        "schedule_label": "每月消费达标",
        "path": "平安口袋银行 App → 信用卡 → 日日惊喜",
    },
    {
        "id": "rec_spdb_66",
        "title": "浦发「66生活」每日 10 点一元购茶饮/立减金",
        "summary": "浦大喜奔 App「66生活」专区每日 10 点开放 1 元购喜茶/霸王茶姬/瑞幸及商超立减券，周四叠加超6红包。",
        "banks": ["spdb"],
        "card_type": "credit",
        "category": "dining",
        "value_hint": "1元购 / 省¥15",
        "estimated_yuan": 15.0,
        "schedule_type": "weekly",
        "weekdays": [4],
        "schedule_label": "每日 10:00 / 周四超6加码",
        "path": "浦大喜奔 App → 66生活",
    },
    {
        "id": "rec_cib_life",
        "title": "兴业生活「积分兑饮品券」与 6 元观影",
        "summary": "兴业信用卡可用积分在兴业生活兑换星巴克/瑞幸/喜茶饮品券，部分达标客户享 6 元电影票与打车立减。",
        "banks": ["cib"],
        "card_type": "credit",
        "category": "points",
        "value_hint": "约 ¥15~30",
        "estimated_yuan": 18.0,
        "schedule_type": "monthly",
        "weekdays": [],
        "schedule_label": "每月可兑",
        "path": "兴业生活 App → 积分 / 权益中心",
    },
    {
        "id": "rec_ceb_fri",
        "title": "光大「约惠星期五」10 元享美食与微信立减",
        "summary": "每周五在阳光惠生活 App 抢 10 元吃美食、满减商超券及支付宝/微信支付立减金。",
        "banks": ["ceb"],
        "card_type": "credit",
        "category": "dining",
        "value_hint": "省 ¥10~30",
        "estimated_yuan": 15.0,
        "schedule_type": "weekly",
        "weekdays": [5],
        "schedule_label": "每周五 10:00",
        "path": "阳光惠生活 App → 约惠星期五",
    },
    {
        "id": "rec_psbc_home",
        "title": "邮储「悦享家庭日」周六满减 + 邮储数币红包",
        "summary": "每周六邮储信用卡享商超餐饮满减；开通邮储数字人民币钱包不定期发放满 10 减 1 / 满 20 减 5 通用红包。",
        "banks": ["psbc", "ecny"],
        "card_type": "both",
        "category": "lijian",
        "value_hint": "约 ¥5~20",
        "estimated_yuan": 10.0,
        "schedule_type": "weekly",
        "weekdays": [6],
        "schedule_label": "每周六 / 数币不定期",
        "path": "邮储信用卡 App / 邮储银行 App 搜「数币」",
    },
    {
        "id": "rec_cmbc_day",
        "title": "民生「聚惠民生日」满减与全民生活领券",
        "summary": "民生信用卡在全民生活 App 每日可领餐饮、话费、水电缴费立减券，消费达标可兑咖啡茶饮权益。",
        "banks": ["cmbc"],
        "card_type": "credit",
        "category": "repay",
        "value_hint": "约 ¥5~15",
        "estimated_yuan": 10.0,
        "schedule_type": "monthly",
        "weekdays": [],
        "schedule_label": "每周/月度更新",
        "path": "全民生活 App → 聚惠民生日",
    },
    {
        "id": "rec_hxb_weekly",
        "title": "华夏「华彩生活」周二/周五支付立减与生活券",
        "summary": "华夏信用卡在华彩生活 App 领餐饮、充值立减券，叠加微信/支付宝绑卡首刷及消费达标返刷卡金。",
        "banks": ["hxb"],
        "card_type": "credit",
        "category": "lijian",
        "value_hint": "约 ¥5~20",
        "estimated_yuan": 10.0,
        "schedule_type": "weekly",
        "weekdays": [2, 5],
        "schedule_label": "每周二、周五",
        "path": "华彩生活 App → 首页优惠专区",
    },
    {
        "id": "rec_unionpay_62vip",
        "title": "云闪付「62VIP 回本券」+ 每日签到积点换还款券",
        "summary": "云闪付 62VIP 每月必领 6 元回本券（支持水电煤/信用卡还款/京东/美团），每日签到攒积点可换无门槛还款立减券。",
        "banks": ["unionpay"],
        "card_type": "both",
        "category": "repay",
        "value_hint": "月稳赚 ¥6~20",
        "estimated_yuan": 8.0,
        "schedule_type": "monthly",
        "weekdays": [],
        "schedule_label": "每月 1 日重置 + 每日签到",
        "path": "云闪付 App → 我的 → 62VIP / 签到",
    },
    {
        "id": "rec_ecny_all",
        "title": "数字人民币各银行钱包「月度通用满减红包」",
        "summary": "在「数字人民币」App 开通工/农/中/建/交/邮储/招行钱包，各行每月轮番发放满 10 减 2、满 20 减 5 通用红包。",
        "banks": ["ecny"],
        "card_type": "debit",
        "category": "lijian",
        "value_hint": "约 ¥5~15",
        "estimated_yuan": 8.0,
        "schedule_type": "monthly",
        "weekdays": [],
        "schedule_label": "每月轮番发放",
        "path": "数字人民币 App → 服务 → 消费红包",
    },
]


# ---------------------------------------------------------------------------
# Helpers: Cleaning, Classification, Value Estimation
# ---------------------------------------------------------------------------

def now_beijing() -> datetime:
    return datetime.now(BJ_TZ)


def normalize_wool_slang(text: str) -> str:
    s = html_lib.unescape(str(text or "")).strip()
    for pattern, repl in SLANG_REPLACEMENTS:
        s = re.sub(pattern, repl, s)
    s = re.sub(r"\s+", " ", s).strip()
    return s


def is_noise(text: str) -> bool:
    for kw in NOISE_KEYWORDS:
        if kw in text:
            return True
    return False


def has_promo_signal(text: str) -> bool:
    return any(sig in text for sig in PROMO_SIGNALS)


def detect_banks(text: str) -> List[str]:
    lower = text.lower()
    matched: List[str] = []
    for bank in BANKS:
        for kw in bank["keywords"]:
            if kw.lower() in lower:
                matched.append(bank["id"])
                break
    return matched


def detect_region(text: str) -> Tuple[str, str]:
    """
    Detect province/city restriction from deal text.
    Returns (region_id, region_label), e.g. ('guangdong', '广东·深圳') or ('national', '全国通用').
    """
    cleaned = str(text or "")
    for bank_name in BANK_CITY_FALSE_POSITIVES:
        cleaned = cleaned.replace(bank_name, "")
    # Also avoid false hits like "中国银行" matching nothing or "中行"
    for reg in REGIONS:
        for kw in reg["keywords"]:
            if kw in cleaned:
                if kw == reg["name"]:
                    return reg["id"], reg["name"]
                return reg["id"], f"{reg['name']}·{kw}"
    return "national", "全国通用"


def detect_card_type(text: str, matched_banks: List[str]) -> str:
    has_credit = any(k in text for k in ["信用卡", "白金", "刷卡金", "掌上生活", "买单吧", "发现精彩", "动卡空间", "浦大喜奔", "兴业生活", "阳光惠生活", "全民生活", "最红", "9分享兑", "66生活", "龙卡"])
    has_debit = any(k in text for k in ["储蓄卡", "借记卡", "工资卡", "数币", "数字人民币", "一类卡"])
    if has_credit and not has_debit:
        return "credit"
    if has_debit and not has_credit:
        return "debit"
    if matched_banks == ["ecny"]:
        return "debit"
    return "both"


def detect_category(text: str) -> str:
    if any(k in text for k in ["喜茶", "霸王", "瑞幸", "星巴克", "麦当劳", "肯德基", "外卖", "美食", "餐饮", "饭票", "奶茶", "咖啡", "5折", "半价"]):
        return "dining"
    if any(k in text for k in ["还款", "白条", "电费", "水费", "话费", "缴费", "账单"]):
        return "repay"
    if any(k in text for k in ["加油", "打车", "地铁", "公交", "高铁", "航空", "酒店", "出行", "12306", "高速"]):
        return "travel"
    if any(k in text for k in ["抽奖", "抽", "i豆", "cc豆", "小豆", "积分", "积点", "盲盒", "摇一摇"]):
        return "points"
    return "lijian"


def extract_value_hint(text: str) -> Tuple[str, float]:
    """Extract readable estimated value badge + numeric yuan estimate."""
    # e.g. "最多5次减1.99" / "5次立减2"
    m_multi = re.search(r"(\d{1,2})\s*次\s*(?:立?减|省|返)\s*(\d+(?:\.\d+)?)", text)
    if m_multi:
        cnt, per = int(m_multi.group(1)), float(m_multi.group(2))
        total = round(cnt * per, 2)
        if 0.2 <= total <= 500:
            fmt = f"{total:g}"
            return f"立减 ¥{fmt}", min(total, 80.0)

    # e.g. "满100减50"
    m_full = re.search(r"满\s*(\d+(?:\.\d+)?)\s*减\s*(\d+(?:\.\d+)?)", text)
    if m_full:
        disc = float(m_full.group(2))
        return f"满{m_full.group(1)}减{m_full.group(2)}", min(disc, 100.0)

    # e.g. "500返20" / "满500返20"
    m_back = re.search(r"(?:满\s*)?(\d{2,4})\s*返\s*(\d+(?:\.\d+)?)", text)
    if m_back and float(m_back.group(1)) > float(m_back.group(2)):
        val = float(m_back.group(2))
        return f"返现 ¥{m_back.group(2)}", min(val, 100.0)

    m_range = re.search(r"(?:立减|抽|领|送|省|返)\s*(\d+(?:\.\d+)?)\s*[-~～至]\s*(\d+(?:\.\d+)?)\s*元?", text)
    if m_range:
        lo, hi = float(m_range.group(1)), float(m_range.group(2))
        est = round((lo + min(hi, lo * 3 + 10)) / 2, 1)
        return f"立减 ¥{m_range.group(1)}~{m_range.group(2)}", min(est, 50.0)

    if any(k in text for k in ["1元购", "一元购", "1分钱"]):
        return "1元/1分购", 15.0

    m_dash = re.search(r"(?<!\d)(\d{1,3})-(\d{1,2})(?!\d)", text)
    if m_dash and int(m_dash.group(1)) > int(m_dash.group(2)):
        return f"满{m_dash.group(1)}减{m_dash.group(2)}", float(m_dash.group(2))

    m_max = re.search(r"(?:最高|至高)\s*(?:立?减|立返|返|省)\s*(\d+(?:\.\d+)?)\s*元?", text)
    if m_max:
        val = float(m_max.group(1))
        return f"最高减 ¥{m_max.group(1)}", min(val, 50.0)

    m_yuan = re.search(r"(\d+(?:\.\d+)?)\s*(?:元|块|大毛)(?:微信)?(?:立减金|红包|代金券|消费券|刷卡金|通用)?", text)
    if m_yuan:
        val = float(m_yuan.group(1))
        if 0.1 <= val <= 500:
            return f"约 ¥{m_yuan.group(1)}", min(val, 80.0)

    m_pre_lj = re.search(r"(\d+(?:\.\d+)?)\s*(?:微信)?(?:立减金|立减|红包|消费券|代金券|刷卡金)", text)
    if m_pre_lj:
        val = float(m_pre_lj.group(1))
        if 0.1 <= val <= 500:
            return f"约 ¥{m_pre_lj.group(1)}", min(val, 80.0)

    m_trail = re.search(r"(?:立减金|红包|立减|减)\s*(\d+(?:\.\d+)?)", text)
    if m_trail:
        val = float(m_trail.group(1))
        if 0.1 <= val <= 200:
            return f"约 ¥{m_trail.group(1)}", min(val, 50.0)

    m_lead = re.search(r"(?:抽|领|送)\s*(\d+(?:\.\d+)?)\s*(?:微信|支付宝|立减)", text)
    if m_lead:
        val = float(m_lead.group(1))
        if 0.1 <= val <= 200:
            return f"约 ¥{m_lead.group(1)}", min(val, 50.0)

    if "5折" in text or "半价" in text:
        return "5折特惠", 20.0
    if "大毛" in text:
        return "热门大毛", 15.0
    if any(k in text for k in ["i豆", "cc豆", "小豆", "积分", "积点", "抽奖"]):
        return "抽积分/红包", 3.0
    return "限时优惠", 5.0


def make_deal_id(prefix: str, text: str) -> str:
    norm = re.sub(r"[^\u4e00-\u9fa5a-zA-Z0-9]", "", text).lower()[:36]
    digest = hashlib.md5(f"{prefix}:{norm}".encode("utf-8")).hexdigest()[:10]
    return f"{prefix}_{digest}"


def load_json_safe(path: Path) -> Optional[Dict[str, Any]]:
    if not path.exists():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return None


def atomic_write_json(path: Path, payload: Dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, path)
    logger.info("Saved %s (%d bytes)", path, path.stat().st_size)


# ---------------------------------------------------------------------------
# Source A: 0818tuan Live Chinese Wool Feed (Primary Real-Time Source)
# ---------------------------------------------------------------------------

def _fetch_0818_detail_snippet(session: requests.Session, url: str) -> str:
    try:
        r = session.get(url, timeout=8)
        if r.status_code != 200:
            return ""
        r.encoding = "utf-8"
        # Extract main post paragraph text cleanly without external dependencies
        m = re.search(r'<div[^>]+class="[^"]*xbcontent[^"]*"[^>]*>(.*?)</div>', r.text, re.S | re.I)
        if not m:
            m = re.search(r'<div[^>]+id="[^"]*content[^"]*"[^>]*>(.*?)</div>', r.text, re.S | re.I)
        if not m:
            return ""
        text = re.sub(r"<[^>]+>", " ", m.group(1))
        text = normalize_wool_slang(text)
        # Strip prev/next post navigation links and boilerplate
        text = re.split(r"上一篇[：:]|下一篇[：:]|加入收藏|相关推荐|免责声明", text)[0]
        text = re.sub(r"https?://\S+", "", text)
        text = re.sub(r"\s+", " ", text).strip()
        return text[:115] + ("..." if len(text) > 115 else "")
    except Exception:
        return ""


def fetch_0818tuan_deals(max_pages: int = 16) -> Tuple[List[Dict[str, Any]], str]:
    """
    Scrape latest bank & payment card wool posts from 0818tuan.com (with xianbaobaba fallback).
    """
    session = requests.Session()
    session.headers.update(HTTP_HEADERS)
    # Bypass local broken proxy if direct works, while respecting GitHub Actions clean network
    bases = ["http://www.0818tuan.com", "http://www.xianbaobaba.com"]

    working_base: Optional[str] = None
    first_html = ""
    for base in bases:
        try:
            r = session.get(f"{base}/list-1-0.html", timeout=10)
            if r.status_code == 200 and "/xbhd/" in r.text:
                r.encoding = "utf-8"
                working_base = base
                first_html = r.text
                break
        except Exception as exc:
            logger.warning("0818 mirror %s failed: %s", base, exc)

    if not working_base:
        raise RuntimeError("All 0818tuan live wool mirrors unreachable")

    page_htmls: Dict[int, str] = {0: first_html}

    def _fetch_page(pg: int) -> Tuple[int, str]:
        time.sleep(random.uniform(0.08, 0.22))
        r = session.get(f"{working_base}/list-1-{pg}.html", timeout=10)
        r.raise_for_status()
        r.encoding = "utf-8"
        return pg, r.text

    with ThreadPoolExecutor(max_workers=4) as ex:
        futures = [ex.submit(_fetch_page, pg) for pg in range(1, max_pages)]
        for fut in as_completed(futures):
            try:
                pg, html_txt = fut.result()
                page_htmls[pg] = html_txt
            except Exception:
                continue

    raw_deals: List[Dict[str, Any]] = []
    seen_ids = set()
    now_bj = now_beijing()
    today_str = now_bj.strftime("%m-%d")
    yesterday_str = (now_bj - timedelta(days=1)).strftime("%m-%d")
    now_hm = now_bj.strftime("%H:%M")

    for pg in sorted(page_htmls.keys()):
        html_txt = page_htmls[pg]
        pattern = re.compile(
            r'<a\s+href="(/xbhd/\d+\.html)"[^>]+title="([^"]+)"[^>]*>(?:<span[^>]*>([^<]*)</span>)?',
            re.I,
        )
        for m in pattern.finditer(html_txt):
            href, raw_title, badge = m.group(1), m.group(2), (m.group(3) or "").strip()
            clean_title = normalize_wool_slang(raw_title)
            if len(clean_title) < 4 or is_noise(clean_title):
                continue

            banks = detect_banks(clean_title)
            if not banks:
                continue
            if not has_promo_signal(clean_title):
                continue

            deal_id = make_deal_id("xb", clean_title)
            if deal_id in seen_ids:
                continue
            seen_ids.add(deal_id)

            val_hint, est_yuan = extract_value_hint(clean_title)
            if re.match(r"^\d{2}:\d{2}$", badge):
                day_prefix = yesterday_str if badge > now_hm else today_str
                pub_display = f"{day_prefix} {badge}"
            else:
                pub_display = badge or today_str
            url = f"{working_base}{href}"

            display_title = clean_title if len(clean_title) <= 58 else clean_title[:56] + "…"
            extra_summary = clean_title if len(clean_title) > 58 else ""
            reg_id, reg_label = detect_region(clean_title)

            raw_deals.append(
                {
                    "id": deal_id,
                    "title": display_title,
                    "summary": extra_summary,
                    "banks": banks,
                    "card_type": detect_card_type(clean_title, banks),
                    "category": detect_category(clean_title),
                    "region": reg_id,
                    "region_label": reg_label,
                    "value_hint": val_hint,
                    "estimated_yuan": round(est_yuan, 1),
                    "source": "实时线报",
                    "url": url,
                    "published_at": pub_display,
                    "is_new": True,
                    "priority": 100 - pg * 2 + min(est_yuan, 25),
                }
            )

    # Fetch brief detail snippet for top 24 deals to make cards immediately actionable
    top_for_detail = raw_deals[:24]
    with ThreadPoolExecutor(max_workers=5) as ex:
        fut_map = {ex.submit(_fetch_0818_detail_snippet, session, d["url"]): d for d in top_for_detail}
        for fut in as_completed(fut_map):
            deal = fut_map[fut]
            snippet = fut.result()
            if snippet and snippet != deal["title"]:
                deal["summary"] = snippet
                if deal.get("region") == "national":
                    r_id, r_lbl = detect_region(snippet)
                    if r_id != "national":
                        deal["region"] = r_id
                        deal["region_label"] = r_lbl
                if deal.get("value_hint") in ("限时优惠", "抽积分/红包"):
                    vh, ey = extract_value_hint(f"{deal['title']} {snippet}")
                    if vh != "限时优惠":
                        deal["value_hint"] = vh
                        deal["estimated_yuan"] = round(ey, 2)

    for d in raw_deals:
        if not d["summary"]:
            bank_names = " / ".join(BANK_BY_ID[b]["app_name"] for b in d["banks"][:2] if b in BANK_BY_ID)
            d["summary"] = f"点开原文查看最新活动路径（对应 App：{bank_names}），名额有限先到先得。"

    logger.info("0818tuan scraped %d clean bank wool deals across %d pages", len(raw_deals), len(page_htmls))
    return raw_deals[:45], working_base


# ---------------------------------------------------------------------------
# Source B: Google News Chinese RSS (Official & Media Bank Promos)
# ---------------------------------------------------------------------------

def fetch_google_news_bank_deals() -> List[Dict[str, Any]]:
    queries = [
        '("微信立减金" OR "支付宝立减" OR "刷卡金") ("银行" OR "储蓄卡" OR "信用卡") -回收 -套路 -采购 when:21d',
        '("招商银行" OR "建设银行" OR "工商银行" OR "农业银行" OR "中国银行") ("立减金" OR "满减" OR "消费券" OR "半价" OR "刷卡金") -回收 -采购 -招标 -获评 -财报 when:21d',
        '("交通银行" OR "广发银行" OR "中信银行" OR "平安银行" OR "浦发银行" OR "兴业银行" OR "光大银行" OR "邮储银行") ("立减" OR "满减" OR "消费券" OR "半价" OR "福利") -回收 -采购 -获评 -答卷 -业绩 when:21d',
        '("云闪付" OR "数字人民币") ("立减" OR "满减" OR "消费券" OR "红包") -采购 -招标 -调研 when:21d',
    ]

    session = requests.Session()
    session.headers.update(HTTP_HEADERS)
    deals: List[Dict[str, Any]] = []
    seen_ids = set()

    def _query_one(q: str) -> List[Dict[str, Any]]:
        url = (
            "https://news.google.com/rss/search?q="
            + urllib.parse.quote(q)
            + "&hl=zh-CN&gl=CN&ceid=CN:zh-Hans"
        )
        r = session.get(url, timeout=14)
        r.raise_for_status()
        root = ET.fromstring(r.content)
        out = []
        for item in root.findall(".//item")[:20]:
            raw_title = item.findtext("title") or ""
            link = (item.findtext("link") or "").strip()
            pub_raw = (item.findtext("pubDate") or "").strip()
            source_name = (item.findtext("source") or "官方/资讯").strip()

            # Strip trailing " - SourceName" from Google News titles
            title = re.sub(r"\s*[-–—]\s*[^-–—]{2,20}$", "", raw_title).strip()
            title = normalize_wool_slang(title)
            if len(title) < 6 or is_noise(title):
                continue

            banks = detect_banks(title)
            if not banks or not has_promo_signal(title):
                continue

            pub_dt: Optional[datetime] = None
            pub_str = now_beijing().strftime("%m-%d")
            is_recent = False
            if pub_raw:
                try:
                    pub_dt = parsedate_to_datetime(pub_raw).astimezone(BJ_TZ)
                    pub_str = pub_dt.strftime("%m-%d")
                    is_recent = (now_beijing() - pub_dt) <= timedelta(days=5)
                except Exception:
                    pass

            val_hint, est_yuan = extract_value_hint(title)
            reg_id, reg_label = detect_region(title)
            display_title = title if len(title) <= 56 else title[:54] + "…"
            summary_txt = (
                f"{title}（来源：{source_name}）"
                if len(title) > 56
                else f"来源：{source_name} · 近期公开银行消费立减与促销资讯，点击查看活动细则与参与方式。"
            )
            out.append(
                {
                    "id": make_deal_id("gn", title),
                    "title": display_title,
                    "summary": summary_txt,
                    "banks": banks,
                    "card_type": detect_card_type(title, banks),
                    "category": detect_category(title),
                    "region": reg_id,
                    "region_label": reg_label,
                    "value_hint": val_hint,
                    "estimated_yuan": round(est_yuan, 1),
                    "source": source_name if len(source_name) <= 10 else "银行资讯",
                    "url": link,
                    "published_at": pub_str,
                    "is_new": is_recent,
                    "priority": (70 if is_recent else 50) + min(est_yuan, 20),
                }
            )
        return out

    with ThreadPoolExecutor(max_workers=4) as ex:
        futures = [ex.submit(_query_one, q) for q in queries]
        for fut in as_completed(futures):
            try:
                for item in fut.result():
                    if item["id"] not in seen_ids:
                        seen_ids.add(item["id"])
                        deals.append(item)
            except Exception as exc:
                logger.warning("Google News RSS query failed: %s", exc)

    logger.info("Google News RSS extracted %d clean bank promo articles", len(deals))
    return deals[:25]


# ---------------------------------------------------------------------------
# Optional Mobile Push Notification (Bark / PushPlus / ServerChan)
# ---------------------------------------------------------------------------

def send_push_notifications(live_deals: List[Dict[str, Any]], updated_at: str) -> None:
    bark_url = os.environ.get("BARK_URL", "").strip().rstrip("/")
    pushplus_token = os.environ.get("PUSHPLUS_TOKEN", "").strip()
    sc_key = os.environ.get("SERVERCHAN_KEY", "").strip()
    if not (bark_url or pushplus_token or sc_key):
        return

    my_banks_raw = os.environ.get("MY_BANKS", "").strip()
    my_banks = {x.strip().lower() for x in my_banks_raw.split(",") if x.strip()} if my_banks_raw else set()
    my_region = os.environ.get("MY_REGION", "").strip().lower()

    picked = [
        d for d in live_deals
        if (not my_banks or any(b in my_banks for b in d.get("banks", [])))
        and (not my_region or d.get("region", "national") in ("national", my_region))
    ][:8]
    if not picked:
        picked = live_deals[:6]
    if not picked:
        return

    title = f"卡毛雷达更新 · 发现 {len(picked)} 条最新银行卡羊毛"
    lines = [f"更新时间：{updated_at}（每2天自动巡检）\n"]
    for i, d in enumerate(picked, 1):
        b_label = "/".join(BANK_BY_ID[b]["short_name"] for b in d["banks"][:2] if b in BANK_BY_ID)
        lines.append(f"{i}. [{b_label}] {d['title']}（{d['value_hint']}）")
    body = "\n".join(lines)

    if bark_url:
        try:
            requests.post(bark_url, json={"title": title, "body": body, "group": "卡毛雷达"}, timeout=10)
            logger.info("Sent Bark push notification")
        except Exception as exc:
            logger.warning("Bark push failed: %s", exc)

    if pushplus_token:
        try:
            requests.post(
                "https://www.pushplus.plus/send",
                json={"token": pushplus_token, "title": title, "content": body.replace("\n", "<br>"), "template": "html"},
                timeout=10,
            )
            logger.info("Sent PushPlus notification")
        except Exception as exc:
            logger.warning("PushPlus push failed: %s", exc)

    if sc_key:
        try:
            requests.post(
                f"https://sctapi.ftqq.com/{sc_key}.send",
                data={"title": title, "desp": body},
                timeout=10,
            )
            logger.info("Sent ServerChan notification")
        except Exception as exc:
            logger.warning("ServerChan push failed: %s", exc)


# ---------------------------------------------------------------------------
# Main Orchestrator
# ---------------------------------------------------------------------------

def main() -> None:
    now_bj = now_beijing()
    updated_at = now_bj.strftime("%Y-%m-%d %H:%M")
    update_date = now_bj.strftime("%Y-%m-%d")

    logger.info("=== Starting CardWool Radar Update (%s CST) ===", updated_at)

    prev_data = load_json_safe(DEALS_PATH)
    warnings: List[str] = []
    source_stats: Dict[str, Any] = {}
    live_deals: List[Dict[str, Any]] = []

    # 1. Source A: 0818tuan real-time wool feed
    try:
        xb_deals, mirror_used = fetch_0818tuan_deals(max_pages=15)
        live_deals.extend(xb_deals)
        source_stats["realtime_feed"] = {"status": "success", "count": len(xb_deals), "mirror": mirror_used}
    except Exception as exc:
        logger.warning("Realtime wool feed failed: %s", exc)
        source_stats["realtime_feed"] = {"status": "failed", "count": 0}
        warnings.append("实时线报源临时超时，已自动切换资讯源/缓存兜底")

    # 2. Source B: Google News Chinese RSS (overseas-native reliable source)
    try:
        gn_deals = fetch_google_news_bank_deals()
        live_deals.extend(gn_deals)
        source_stats["news_rss"] = {"status": "success", "count": len(gn_deals)}
    except Exception as exc:
        logger.warning("Google News RSS failed: %s", exc)
        source_stats["news_rss"] = {"status": "failed", "count": 0}
        warnings.append("银行官方资讯 RSS 抓取异常")

    # 3. Fault-tolerant fallback: preserve previous valid live_deals if both live sources failed
    if not live_deals:
        if prev_data and isinstance(prev_data.get("live_deals"), list) and prev_data["live_deals"]:
            live_deals = prev_data["live_deals"]
            warnings.append("实时抓取暂不可用，已完整保留上一期有效羊毛线报")
        else:
            logger.warning("No live deals fetched and no previous cache found; continuing with recurring calendar.")

    # Sort combined live_deals by priority desc, remove internal priority field
    live_deals.sort(key=lambda x: x.get("priority", 0), reverse=True)
    cleaned_live: List[Dict[str, Any]] = []
    seen_titles = set()
    for d in live_deals:
        key = re.sub(r"[^\u4e00-\u9fa5a-zA-Z0-9]", "", d["title"])[:24]
        if key in seen_titles:
            continue
        seen_titles.add(key)
        item = {k: v for k, v in d.items() if k != "priority"}
        cleaned_live.append(item)

    # Strip internal keyword lists from public banks & regions catalogs
    public_banks = [
        {k: v for k, v in b.items() if k != "keywords"}
        for b in BANKS
    ]
    public_regions = [
        {"id": r["id"], "name": r["name"], "hot": r["hot"], "cities": r["keywords"][:8]}
        for r in REGIONS
    ]
    recurring_with_region = [
        {**r, "region": r.get("region", "national"), "region_label": r.get("region_label", "全国通用")}
        for r in RECURRING_DEALS
    ]

    overall_status = "success" if not warnings else "partial"

    payload = {
        "updated_at": updated_at,
        "update_date": update_date,
        "next_update_hint": "每 2 天北京时间 08:30 自动全网巡检更新",
        "status": overall_status,
        "warnings": warnings,
        "sources": source_stats,
        "stats": {
            "bank_count": len(public_banks),
            "live_count": len(cleaned_live),
            "recurring_count": len(recurring_with_region),
        },
        "regions": public_regions,
        "banks": public_banks,
        "live_deals": cleaned_live[:50],
        "recurring_deals": recurring_with_region,
    }

    atomic_write_json(DEALS_PATH, payload)
    send_push_notifications(cleaned_live, updated_at)
    logger.info(
        "=== CardWool Update Finished: status=%s, live=%d, recurring=%d ===",
        overall_status,
        len(cleaned_live[:50]),
        len(RECURRING_DEALS),
    )


if __name__ == "__main__":
    main()
